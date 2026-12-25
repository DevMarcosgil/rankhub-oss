// src/field/plan-ai.js - AI reading of a plan takeoff's sheets (migration 341 field_plan_analyses, plan-ai-web lane A).
// The model reports only text PRINTED on the drawing (notes, labels, schedules, printed dimensions and scales). It never estimates a
// size, area, quantity or price, and it never writes markups or totals. One vision call per ready sheet (the sheet raster shrunk to a
// 1568 px long edge), then one text-only call that merges the per-sheet notes. Sheet results are saved after every sheet, so a crashed
// run resumes without paying twice. Model output that does not match the exact shape marks that sheet failed; the analysis goes on and
// the summary says which sheets were skipped. Spend goes through the photo AI client (the same metered ledger as every Claude call).
// Tests inject deps.client (a fake with messages()); no test ever reaches the paid API.
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { q, one } from '../db.js';
import { tx, fail, str, idOf } from '../crm/store.js';
import { readRow, lockMeasure, jsonOf } from './measure.js';
import * as plan from './plan.js';
import * as files from './files.js';
import { pageTextThreaded } from './plan-raster-thread.js';
import { asNeeds, createClient, NEEDS_CODES } from './photo-ai-client.js';
import { parseJsonLoose, isConfigured, ClaudeError } from '../integrations/claude.js';
import { aiPrices } from '../config.js';
import { enqueue } from '../jobs.js';

export const JOB_TYPE = 'field/plan-analyze';
export const MAX_SHEETS = 20;
export const IMAGE_EDGE = 1568;
export const SHEET_BUDGET_MS = 40000; // one job run reads sheets until this much time is spent, then requeues
export const STALE_MINUTES = 30; // an analysis with no progress for this long is failed so a new one can start
export const ITEM_KINDS = ['roof', 'material', 'dimension', 'note', 'detail'];
const MAX_ITEMS = 80;
// Output limits. The spend reservation is made from max_tokens x the output price (meteredAnthropicCall), so these are also the most one call can hold
// back from the budget. A sheet with 80 items of 600 characters is about 12k characters (3-4k tokens); the merge repeats up to 80+80+120 entries.
export const SHEET_TOKENS = 8000;
export const MERGE_TOKENS = 12000;
export const MAX_JOB_FAILURES = 5; // src/jobs.js: the fifth failure leaves the job failed for good

// Test seam: deps.client replaces the Claude client, deps.enqueue the job enqueue.
export const deps = { client: null, enqueue };
// One merge call at the 12000 token limit can take minutes; the default 90 s timeout would cut it off AFTER it was reserved, which leaves the request held
// as possibly charged. 280 s covers the limits. A single call can therefore outlast a tick (see advanceAnalysis): the job lease is renewed by its heartbeat while
// the call is in flight, and the tick deadline is checked between calls, never during one.
export const CALL_TIMEOUT_MS = 280000;
export const clientOf = () => deps.client || createClient({ timeoutMs: CALL_TIMEOUT_MS });

// ---------- prompts ----------
export const SHEET_SYSTEM = [
  "You read one sheet of a construction or roofing plan set and report only what is printed on it.",
  'Rules:',
  '- Report the text, notes, labels, schedules and dimensions exactly as the sheet prints them. Copy numbers as printed, with their units.',
  '- Never estimate or calculate. Do not measure anything off the drawing, do not work out an area, a length or a quantity, and do not give a price or a cost. If a size is not printed as text on the sheet, do not give one.',
  '- If part of the text is hard to read, write [unreadable] for that part. If the sheet prints nothing relevant, return an empty items list.',
  '- Take the sheet number and title from the title block. For printed_scale, copy every drawing scale the sheet prints (title block or a view label under a drawing); when there are several, separate them with "; " and name the view, for example "Site Plan 1\" = 40\'-0\"". If the sheet prints no scale, use null.',
  '- You may also get the text stored in the PDF for this sheet. It has the exact characters but its order can be jumbled and it can hold text that other drawing covers. Use it to read small print exactly, and only report text you can also place on the sheet. Markup labels are notes a person added to the PDF; report them as printed labels.',
  'Answer with one JSON object and nothing else, in exactly this shape:',
  '{"sheet_number": string or null, "sheet_title": string or null, "printed_scale": string or null, "items": [{"kind": "roof" | "material" | "dimension" | "note" | "detail", "text": string, "where": string}], "questions": [string]}',
  'kind roof: roof type, slope, drainage, flashing or other roofing text. material: a material, product or specification. dimension: a size printed as text. note: any other general note. detail: a named detail callout.',
  '"where" says where on the sheet the text sits, for example "title block", "general notes" or "detail 3". "questions" lists things a person should confirm because the sheet is unclear or contradicts itself; use [] when there are none.',
].join('\n');

export const MERGE_SYSTEM = [
  'You combine notes taken from the sheets of one plan set into a short summary. Use only the notes you are given; add no facts.',
  'Rules:',
  '- Every entry in scope_items, materials and printed_dimensions must copy the text of one note item word for word (a note item text, or a part of it), and name the sheet numbers (the "sheet" value of the notes) whose item holds it. Do not reword, round, combine or add to it; an entry that is not found in the sheet it names is thrown away.',
  '- Never estimate or calculate a size, area, quantity or price, and do not add numbers together. List a dimension only as a sheet printed it.',
  '- The block "Measured by a person" (if present) is not from the drawing text. Do not repeat it as printed text.',
  '- If the reader asked a question, answer it in "overview" using only the notes, and say what the drawing does not print.',
  'Answer with one JSON object and nothing else, in exactly this shape:',
  '{"overview": string, "scope_items": [{"text": string, "sheets": [integer]}], "materials": [{"text": string, "sheets": [integer]}], "printed_dimensions": [{"text": string, "sheet": integer}], "questions": [string]}',
].join('\n');

// Structured output: the API holds the reply to these schemas, so text copied from a drawing (inch marks such as 1/8" or 30"x30") is always
// escaped and can never break the JSON the way a free-text reply can. The strict validators below still check every field.
const nullStr = { type: ['string', 'null'] };
const intList = { type: 'array', items: { type: 'integer' } };
export const SHEET_SCHEMA = { type: 'object', additionalProperties: false, required: ['sheet_number', 'sheet_title', 'printed_scale', 'items', 'questions'], properties: {
    sheet_number: nullStr, sheet_title: nullStr, printed_scale: nullStr,
    items: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['kind', 'text', 'where'], properties: {
      kind: { type: 'string', enum: ITEM_KINDS }, text: { type: 'string' }, where: { type: 'string' } } } },
    questions: { type: 'array', items: { type: 'string' } } } };
export const SUMMARY_SCHEMA = { type: 'object', additionalProperties: false, required: ['overview', 'scope_items', 'materials', 'printed_dimensions', 'questions'], properties: {
    overview: { type: 'string' },
    scope_items: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['text', 'sheets'], properties: { text: { type: 'string' }, sheets: intList } } },
    materials: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['text', 'sheets'], properties: { text: { type: 'string' }, sheets: intList } } },
    printed_dimensions: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['text', 'sheet'], properties: { text: { type: 'string' }, sheet: { type: 'integer' } } } },
    questions: { type: 'array', items: { type: 'string' } } } };

// ---------- strict validation of model output ----------
const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
const sameKeys = (o, keys) => Object.keys(o).length === keys.length && keys.every(k => Object.hasOwn(o, k));
const textOk = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const nullText = (v, max) => v === null || (typeof v === 'string' && v.length <= max);
const strList = (v, n, max) => Array.isArray(v) && v.length <= n && v.every(x => textOk(x, max));

// The exact per-sheet shape, or { ok: false, error }. A dimension item with no digit is kept as a note: it states no size, and one such line must not
// throw away a sheet that was already paid for.
export function validateSheet(raw) {
  const bad = error => ({ ok: false, error });
  if (!isObj(raw)) return bad('the reply was not a JSON object');
  if (!sameKeys(raw, ['sheet_number', 'sheet_title', 'printed_scale', 'items', 'questions'])) return bad('the reply did not have exactly the expected fields');
  if (!nullText(raw.sheet_number, 40) || !nullText(raw.sheet_title, 200) || !nullText(raw.printed_scale, 300)) return bad('sheet number, title or scale was not text or null');
  if (!Array.isArray(raw.items) || raw.items.length > MAX_ITEMS) return bad(`items must be a list of at most ${MAX_ITEMS}`);
  for (const it of raw.items) {
    if (!isObj(it) || !sameKeys(it, ['kind', 'text', 'where'])) return bad('an item did not have exactly kind, text and where');
    if (!ITEM_KINDS.includes(it.kind)) return bad(`item kind "${String(it.kind).slice(0, 30)}" is not one of ${ITEM_KINDS.join(', ')}`);
    if (!textOk(it.text, 600) || typeof it.where !== 'string' || it.where.length > 200) return bad('an item had empty or oversize text');
  }
  if (!strList(raw.questions, 20, 300)) return bad('questions must be a list of short text');
  return { ok: true, value: { sheet_number: raw.sheet_number || null, sheet_title: raw.sheet_title || null, printed_scale: raw.printed_scale || null,
    items: raw.items.map(i => ({ kind: i.kind === 'dimension' && !/\d/.test(i.text) ? 'note' : i.kind, text: i.text.trim(), where: i.where.trim() })), questions: raw.questions.map(s => s.trim()) } };
}

// The merged summary, or { ok: false, error }. `known` is the list of sheet numbers that were read.
export function validateSummary(raw, known) {
  const bad = error => ({ ok: false, error });
  if (!isObj(raw) || !sameKeys(raw, ['overview', 'scope_items', 'materials', 'printed_dimensions', 'questions'])) return bad('the reply did not have exactly the expected fields');
  if (!textOk(raw.overview, 4000)) return bad('overview was empty or too long');
  const set = new Set(known);
  const sheetsOk = v => Array.isArray(v) && v.length > 0 && v.length <= 20 && v.every(n => Number.isInteger(n) && set.has(n));
  const listOf = v => Array.isArray(v) && v.length <= 80 && v.every(x => isObj(x) && sameKeys(x, ['text', 'sheets']) && textOk(x.text, 600) && sheetsOk(x.sheets));
  if (!listOf(raw.scope_items)) return bad('scope_items did not match the shape or named a sheet that was not read');
  if (!listOf(raw.materials)) return bad('materials did not match the shape or named a sheet that was not read');
  if (!Array.isArray(raw.printed_dimensions) || raw.printed_dimensions.length > 120 || !raw.printed_dimensions.every(x => isObj(x) && sameKeys(x, ['text', 'sheet']) && textOk(x.text, 600) && Number.isInteger(x.sheet) && set.has(x.sheet) && /\d/.test(x.text))) return bad('printed_dimensions did not match the shape');
  if (!strList(raw.questions, 30, 300)) return bad('questions must be a list of short text');
  const sheets = a => [...new Set(a)].sort((x, y) => x - y);
  return { ok: true, value: { overview: raw.overview.trim(),
    scope_items: raw.scope_items.map(i => ({ text: i.text.trim(), sheets: sheets(i.sheets) })),
    materials: raw.materials.map(i => ({ text: i.text.trim(), sheets: sheets(i.sheets) })),
    printed_dimensions: raw.printed_dimensions.map(i => ({ text: i.text.trim(), sheet: i.sheet })),
    questions: raw.questions.map(s => s.trim()) } };
}

// ---------- helpers ----------
const msg = e => String(e?.message || e).slice(0, 400);
const sheetsOf = row => { const s = jsonOf(row.sheet_results, null); return isObj(s) ? { requested: s.requested || [], over_cap: s.over_cap || [], sheets: isObj(s.sheets) ? s.sheets : {}, ...(s.merge_attempted ? { merge_attempted: true } : {}), rev: Number(s.rev) || 0 } : { requested: [], over_cap: [], sheets: {}, rev: 0 }; };
export function costMicro(model, input, output) {
  const p = aiPrices(model) || aiPrices();
  return p ? Math.round(Number(input) * p.input + Number(output) * p.output) : null; // tokens x dollars per million tokens = millionths of a dollar
}
// The raster JPEG shrunk so its long edge is at most `edge` px (a smaller image is sent as stored).
export async function shrinkJpeg(buffer, edge = IMAGE_EDGE) {
  const img = await loadImage(buffer);
  const long = Math.max(img.width, img.height);
  if (long <= edge) return buffer;
  const k = edge / long;
  const w = Math.max(1, Math.round(img.width * k)), h = Math.max(1, Math.round(img.height * k));
  const c = createCanvas(w, h);
  c.getContext('2d').drawImage(img, 0, 0, w, h);
  return c.encode('jpeg', 82);
}
export function parsePages(v) {
  if (v === undefined || v === null || v === '') return null;
  let list = v;
  if (typeof v === 'string') {
    const t = v.trim();
    try { list = t.startsWith('[') ? JSON.parse(t) : t.split(/[,\s]+/).filter(Boolean).map(Number); } catch { fail(400, 'pages is not valid'); }
  }
  if (!Array.isArray(list) || !list.length) fail(400, 'pages must be a list of sheet numbers');
  const nums = list.map(Number);
  if (!nums.every(n => Number.isInteger(n) && n > 0)) fail(400, 'pages must be whole sheet numbers from 1');
  return [...new Set(nums)].sort((a, b) => a - b);
}

// ---------- start / read ----------
export function aiReady() { return !!deps.client || isConfigured(); }
export function assertAiReady() { if (!aiReady()) fail(503, 'AI is not set up: the Claude API key (ANTHROPIC_API_KEY) is missing, so nothing was started.'); }

// Closes (as failed) any analysis of the measure with no progress for STALE_MINUTES: a job that died leaves its row running or queued for good otherwise.
export async function expireStale(workspaceId, measureId, db = { run: q }) {
  await db.run("UPDATE field_plan_analyses SET status='failed', error=? WHERE workspace_id=? AND measure_id=? AND status IN ('queued','running') AND updated_at < NOW(3) - INTERVAL ? MINUTE",
    [`Stopped without finishing: no progress for ${STALE_MINUTES} minutes. Sheets already read are saved.`, workspaceId, measureId, STALE_MINUTES]);
}

// Goes on with a failed analysis: sheets already read are kept and never paid for again, so a summary that failed is made again from the saved sheets
// (and any sheet that was never reached is read). Sheets that failed are not retried. Same 409 rule as a new analysis.
async function continueAnalysis(scope, row, analysisId) {
  assertAiReady();
  const id = idOf(analysisId, 'Analysis');
  const out = await tx(async db => {
    await lockMeasure(db, scope, row.id);
    await expireStale(scope.workspaceId, row.id, db);
    const active = await db.get("SELECT id FROM field_plan_analyses WHERE workspace_id=? AND measure_id=? AND status IN ('queued','running') LIMIT 1", [scope.workspaceId, row.id]);
    if (active) fail(409, `An analysis is already running on this plan (#${active.id}). Wait for it to finish.`);
    const a = await db.get('SELECT * FROM field_plan_analyses WHERE id=? AND workspace_id=? AND measure_id=?', [id, scope.workspaceId, row.id]);
    if (!a) fail(404, 'Analysis not found');
    if (a.status !== 'failed' || a.summary) fail(409, 'Only an analysis that failed before it had a summary can be continued.');
    const s = sheetsOf(a);
    if (!s.requested.some(n => s.sheets[String(n)]?.ok)) fail(400, 'No sheet was read in that analysis, so there is nothing to continue. Start a new analysis.');
    const unread = s.requested.filter(n => !s.sheets[String(n)]).length;
    delete s.merge_attempted; // a person asked for it again
    s.rev = (s.rev || 0) + 1; // a run still in flight from before loses its next save
    await db.run("UPDATE field_plan_analyses SET status='queued', error=NULL, sheet_results=? WHERE id=? AND workspace_id=?", [JSON.stringify(s), id, scope.workspaceId]);
    return { requested: s.requested.length, unread };
  });
  await enqueueReady(scope.workspaceId, scope.projectId, row.id);
  return { analysis_id: id, measure_id: Number(row.id), status: 'queued', continued: true, sheets: out.requested, unread_sheets: out.unread, skipped_over_limit: 0 };
}

export async function startAnalysis(scope, input) {
  const row = await readRow(scope, input.measure_id);
  const st = await plan.planStatus(scope, { measure_id: row.id }); // 400 when this is not a plan measure; 404 when the document is not visible
  if (!st.pages.length) fail(400, 'This plan has no sheets');
  if (input.analysis_id !== undefined && input.analysis_id !== null && input.analysis_id !== '') return continueAnalysis(scope, row, input.analysis_id);
  const question = str(input.question, { max: 500, label: 'Question' }) || null;
  const all = st.pages.map(p => p.page_no);
  const asked = parsePages(input.pages);
  let requested, over;
  if (asked) {
    const missing = asked.filter(n => !all.includes(n));
    if (missing.length) fail(400, `This plan has no sheet ${missing.join(', ')}`);
    if (asked.length > MAX_SHEETS) fail(400, `Pick at most ${MAX_SHEETS} sheets per analysis (you picked ${asked.length}).`);
    requested = asked; over = [];
  } else { requested = all.slice(0, MAX_SHEETS); over = all.slice(MAX_SHEETS); }
  assertAiReady();
  const id = await tx(async db => {
    await lockMeasure(db, scope, row.id);
    await expireStale(scope.workspaceId, row.id, db);
    const active = await db.get("SELECT id FROM field_plan_analyses WHERE workspace_id=? AND measure_id=? AND status IN ('queued','running') LIMIT 1", [scope.workspaceId, row.id]);
    if (active) fail(409, `An analysis is already running on this plan (#${active.id}). Wait for it to finish.`);
    const r = await db.run('INSERT INTO field_plan_analyses (workspace_id, project_id, measure_id, question, status, sheet_results, created_by) VALUES (?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, row.id, question, 'queued', JSON.stringify({ requested, over_cap: over, sheets: {} }), scope.userId ?? null]);
    return Number(r.insertId);
  });
  await enqueueReady(scope.workspaceId, scope.projectId, row.id);
  return { analysis_id: id, measure_id: Number(row.id), status: 'queued', sheets: requested.length, skipped_over_limit: over.length };
}

// Queues the analysis job for each waiting analysis of the measure whose requested sheets have all been rendered (ready or failed).
// Called by startAnalysis and by the raster job when it finishes; the dedupe key makes a second call harmless.
export async function enqueueReady(workspaceId, projectId, measureId) {
  const waiting = await q("SELECT id, sheet_results FROM field_plan_analyses WHERE workspace_id=? AND measure_id=? AND status='queued'", [workspaceId, measureId]);
  const out = [];
  for (const a of waiting) {
    const requested = sheetsOf(a).requested;
    const open = await one("SELECT COUNT(*) AS n FROM field_plan_pages WHERE workspace_id=? AND measure_id=? AND status='queued'" + (requested.length ? ` AND page_no IN (${requested.map(() => '?').join(',')})` : ''), [workspaceId, measureId, ...requested]);
    if (Number(open.n) > 0) { await q('UPDATE field_plan_analyses SET updated_at = NOW(3) WHERE id=? AND workspace_id=?', [a.id, workspaceId]); continue; } // the raster job is making progress: not stale
    out.push(await deps.enqueue(JOB_TYPE, { analysis_id: Number(a.id), workspace_id: workspaceId, project_id: projectId, key: `plan-analyze:${a.id}` }, { workspaceId, dedupe: true }));
  }
  return out;
}

// Latest analysis of the measure (or one by id) as the page and the API show it. `sheets` has one entry per requested sheet.
export async function readAnalysis(scope, input) {
  const row = await readRow(scope, input.measure_id);
  await plan.planStatus(scope, { measure_id: row.id }); // visibility of the plan document (404 when hidden)
  await expireStale(scope.workspaceId, row.id); // a dead job reads as failed, never as running for good
  const a = input.analysis_id
    ? await one('SELECT * FROM field_plan_analyses WHERE id=? AND workspace_id=? AND measure_id=?', [idOf(input.analysis_id, 'Analysis'), scope.workspaceId, row.id])
    : await one('SELECT * FROM field_plan_analyses WHERE workspace_id=? AND measure_id=? ORDER BY id DESC LIMIT 1', [scope.workspaceId, row.id]);
  if (input.analysis_id && !a) fail(404, 'Analysis not found');
  return { measure_id: Number(row.id), analysis: a ? analysisOut(a) : null };
}
export function analysisOut(a) {
  const s = sheetsOf(a);
  const sheets = s.requested.map(n => {
    const r = s.sheets[String(n)];
    if (!r) return { sheet: n, status: 'waiting' };
    if (r.attempted) return ['queued', 'running'].includes(a.status) ? { sheet: n, status: 'reading' } : { sheet: n, status: 'failed', error: SENT_UNSAVED }; // sent and still in flight while the run is live
    return r.ok ? { sheet: n, status: 'read', ...r.result } : { sheet: n, status: r.skipped ? 'skipped' : 'failed', error: r.error };
  });
  return {
    id: Number(a.id), measure_id: Number(a.measure_id), question: a.question || null, status: a.status, error: a.error || null,
    progress: { done: sheets.filter(x => x.status !== 'waiting').length, total: sheets.length },
    can_continue: a.status === 'failed' && !a.summary && s.requested.some(n => s.sheets[String(n)]?.ok),
    unread_sheets: s.requested.filter(n => !s.sheets[String(n)]).length,
    sheets, summary: jsonOf(a.summary, null), over_limit_sheets: s.over_cap,
    model: a.model || null, input_tokens: Number(a.input_tokens || 0), output_tokens: Number(a.output_tokens || 0),
    cost_micro: a.cost_micro == null ? null : Number(a.cost_micro), cost_usd: a.cost_micro == null ? null : Math.round(Number(a.cost_micro)) / 1e6,
    created_at: a.created_at, updated_at: a.updated_at,
  };
}

// ---------- the run ----------
// Every save names the version it read and writes the next one. A run that lost the race changes nothing and stops, so two runs cannot overwrite each
// other, and only one of them gets past the marker saved before a paid call. No connection is held during a call: a long call let the server close a
// held connection, which dropped an advisory lock and failed the job as it released it.
const RUN_LOST = 'plan_analysis_run_lost';
async function save(id, workspaceId, state, extra = {}) {
  const read = Number(state.rev) || 0;
  state.rev = read + 1;
  const sets = ['sheet_results=?']; const args = [JSON.stringify(state)];
  for (const [k, v] of Object.entries(extra)) { sets.push(`${k}=?`); args.push(v); }
  const r = await q(`UPDATE field_plan_analyses SET ${sets.join(', ')} WHERE id=? AND workspace_id=? AND COALESCE(CAST(JSON_VALUE(sheet_results, '$.rev') AS UNSIGNED), 0)=?`, [...args, id, workspaceId, read]);
  if (!r.affectedRows) throw Object.assign(new Error('Another run saved this analysis first.'), { code: RUN_LOST });
}
// Ends the analysis as failed (plain message in `error`) and keeps the token and cost counts if given.
async function finishFailed(id, workspaceId, error, tot = null) {
  const text = String(error).slice(0, 500);
  if (tot) await q("UPDATE field_plan_analyses SET status='failed', error=?, input_tokens=?, output_tokens=?, model=?, cost_micro=? WHERE id=? AND workspace_id=?", [text, tot.input_tokens, tot.output_tokens, tot.model, tot.cost_micro, id, workspaceId]);
  else await q("UPDATE field_plan_analyses SET status='failed', error=? WHERE id=? AND workspace_id=?", [text, id, workspaceId]);
  return { done: true, result: { status: 'failed', error: text.slice(0, 200) } };
}

const RELEASE = 'Whoever runs the server can release the hold.'; // releaseSpend is reachable only through scripts/reconcile-spend.mjs, so this is not a button a page owner has
const NOT_RESENT = `This sheet was not read and may have been charged, so it is not sent again. ${RELEASE} A new analysis charges again for every sheet.`;
// The summary (merge) call has its own text: nothing about a sheet was unread, and "Make the summary again" is what sends it once more.
const MERGE_NOT_RESENT = `The summary was not made and may have been charged, so it is not sent again. ${RELEASE} "Make the summary again" sends it once more and charges again.`;
export const SENT_UNSAVED = `This sheet was sent to Claude but the answer was not saved. ${NOT_RESENT}`;
// What a failed Claude call means. kind: needs (not set up), cap (spend limit), refusal (billed, declined), blocked (an identical request is on hold),
// transport (timeout, network, HTTP error: the ledger holds the request as "uncertain" because it may have been charged), other (not a Claude error: rethrown).
// No dollar figure is put in a message: money.view decides who sees dollars.
export function classifyCallError(e, what = 'sheet') {
  const held = what === 'summary' ? MERGE_NOT_RESENT : NOT_RESENT;
  const needs = asNeeds(e);
  if (needs) return { kind: 'needs', message: `AI is not ready: ${needs.message}` };
  if (e?.code === 'refusal') return { kind: 'refusal', message: 'Claude declined to read this sheet.', usage: e.usage, model: e.model };
  if (e?.code === 'cap_reached' || e?.code === 'global_cap_reached') return { kind: 'cap', message: 'The AI spend limit was reached. Sheets already read are saved. Try again after the limit resets or is raised.' };
  if (e?.code === 'spend_request_exists') return { kind: 'blocked', message: `An identical request is already on record. ${held}` };
  if (e instanceof ClaudeError) return { kind: 'transport', message: `Claude gave no answer (${msg(e)}). ${held}` };
  return { kind: 'other', message: msg(e) };
}

// Text matching for the honesty check. fold: NFKC, lower case, curly quotes and primes to straight, every dash to a hyphen, one space.
const fold = t => String(t).normalize('NFKC').toLowerCase()
  .replace(/[\u2018\u2019\u201B\u2032\u00B4`]/g, "'").replace(/[\u201C\u201D\u201F\u2033]/g, '"').replace(/[\u2010-\u2015\u2212]/g, '-').replace(/\s+/g, ' ').trim();
const WORD = /[a-z0-9]/;
const NEGATORS = new Set(['not', 'no', 'never', 'without', 'except', 'excluding', 'nor']);
// True when `needle` occurs in `hay` (both folded) on token boundaries (12,000 is not in 112,000, 40 ft is not in 140 ft) and at least one occurrence
// is not negated: "not 40 ft", "no 40 ft setback" and "without 40 ft" do not support a bare "40 ft". Copying the negation whole ("not 40 ft") is fine.
export function occursClean(hay, needle) {
  if (!needle) return false;
  for (let from = 0; ;) {
    const i = hay.indexOf(needle, from);
    if (i < 0) return false;
    from = i + 1;
    const before = hay[i - 1] ?? '', after = hay[i + needle.length] ?? '';
    const joinsBefore = WORD.test(before) || (/[,.\/]/.test(before) && WORD.test(hay[i - 2] ?? '') && WORD.test(needle[0]));
    const joinsAfter = WORD.test(after) || (/[,.\/]/.test(after) && WORD.test(hay[i + needle.length + 1] ?? '') && WORD.test(needle[needle.length - 1]));
    if (joinsBefore || joinsAfter) continue;
    const words = hay.slice(0, i).split(/[.;:]/).pop().trim().split(' ').slice(-3).map(w => w.replace(/[,"')]+$/, ''));
    if (words.some(w => NEGATORS.has(w))) continue;
    return true;
  }
}

// Entries the merge call returned are kept only when their text is found in a saved item of a sheet they name (folded, on token boundaries, not negated).
// Scope, material and dimension text that is not found there is dropped and counted: the model cannot add a figure the sheets do not print.
// A number in the overview or the questions (the AI's own wording) that no saved item holds, and that the reader did not type, is listed in
// unverified_numbers so the page can warn. Sheet numbers are not counted.
const NUMBER = /\d[\d,]*(?:\.\d+)?/g;
export function verifySummary(value, sheetsState, { readerQuestion = '' } = {}) {
  const items = new Map();
  const itemsOf = n => { if (!items.has(n)) items.set(n, (sheetsState.sheets[String(n)]?.result?.items || []).map(i => fold(i.text))); return items.get(n); };
  const found = (text, n) => { const t = fold(text); return t.length > 0 && itemsOf(n).some(it => occursClean(it, t)); };
  const dropped = { scope_items: 0, materials: 0, printed_dimensions: 0 };
  const keepList = key => value[key].flatMap(e => { const sheets = e.sheets.filter(n => found(e.text, n)); if (!sheets.length) { dropped[key]++; return []; } return [{ ...e, sheets }]; });
  const scope_items = keepList('scope_items'), materials = keepList('materials');
  const printed_dimensions = value.printed_dimensions.filter(d => { if (found(d.text, d.sheet)) return true; dropped.printed_dimensions++; return false; });
  const readSheets = Object.keys(sheetsState.sheets).filter(n => sheetsState.sheets[n]?.ok).map(Number);
  const typed = fold(readerQuestion);
  const unverified_numbers = [];
  // A whole number is exempt only when it names a sheet that was read AND follows the word "sheet" or "sheets" ("sheet 3", "sheets 1, 2 and 3").
  // Anywhere else ("about 15 squares" with 20 sheets read) it is checked like any other figure.
  const SHEET_REF = /\bsheets?\s+(?:no\.?\s*|number\s+|#\s*)?(?:\d+\s*(?:,\s*(?:and\s+)?|and\s+|&\s*)){0,40}$/;
  const check = (where, text) => {
    const f = fold(text);
    for (const m of f.matchAll(NUMBER)) {
      const v = m[0].replace(/[,.]+$/, '');
      if (readSheets.includes(Number(v)) && /^\d+$/.test(v) && SHEET_REF.test(f.slice(0, m.index))) continue;
      if (readSheets.some(n => itemsOf(n).some(it => occursClean(it, v))) || occursClean(typed, v)) continue;
      if (!unverified_numbers.some(x => x.in === where && x.value === v)) unverified_numbers.push({ in: where, value: v });
    }
  };
  check('overview', value.overview);
  for (const qn of value.questions) check('questions', qn);
  return { ...value, scope_items, materials, printed_dimensions, dropped, unverified_numbers };
}

function measuredContext(measureRow) {
  const t = jsonOf(measureRow.totals, null)?.plan;
  if (!t || !(t.by_subject || []).length) return '';
  const lines = t.by_subject.map(s => `- ${s.subject}: ${[s.length_ft ? `${s.length_ft} ft` : '', s.area_sqft ? `${s.area_sqft} sq ft` : '', s.count ? `count ${s.count}` : ''].filter(Boolean).join(', ') || 'no quantity'}`);
  return `\n\nMeasured by a person with scaled markups (not read from the drawing text):\n${lines.join('\n')}`;
}

// The plan's source PDF bytes, or null when the document is gone (the sheet is then sent as an image only).
async function planPdf(measure, workspaceId, projectId) {
  const documentId = Number(jsonOf(measure.plan)?.document_id);
  if (!documentId) return null;
  const doc = await one('SELECT storage_key FROM field_documents WHERE id=? AND workspace_id=? AND project_id=?', [documentId, workspaceId, projectId]);
  return doc?.storage_key ? (await files.readLocal(doc.storage_key)) || null : null;
}
// The text block sent with a sheet image, or '' when the page has no text or it cannot be read (the image still goes; a PDF text problem never fails a
// paid sheet).
export async function sheetText(pdf, sheetNo) {
  if (!pdf) return '';
  let r;
  try { r = await pageTextThreaded(pdf, sheetNo - 1); } catch (e) { console.error('plan-ai: page text could not be read', { sheet: sheetNo, error: msg(e) }); return ''; }
  if (!r || (!r.text && !r.markups)) return '';
  return [
    'Text stored in the PDF for this sheet (exact characters; the order can be jumbled):',
    r.text || '(none)',
    ...(r.markups ? ['Markup labels on this sheet:', r.markups] : []),
    ...(r.truncated ? ['(cut short: the sheet holds more text than this)'] : []),
  ].join('\n');
}

// Reads the sheets of one analysis until the time budget is spent. Returns { done: false, next } to be run again, or { done: true, result }.
// opts: { budgetMs, now } (tests inject the budget or a clock), client via deps.client. On the last job attempt (the engine fails a job for good at
// its fifth failure) an unexpected error ends the analysis as failed instead of leaving it running.
export async function advanceAnalysis(job, opts = {}) {
  try { return await advance(job, opts); } catch (e) {
    if (e?.code === RUN_LOST) return { done: false, next: new Date(Date.now() + 30000) }; // read the saved state again; nothing here is a failure
    const p = job.payload || {};
    if (Number(job.failures || 0) + 1 >= MAX_JOB_FAILURES) return finishFailed(Number(p.analysis_id), Number(p.workspace_id), `The analysis stopped after repeated errors: ${msg(e)} Sheets already read are saved.`);
    throw e;
  }
}

async function advance(job, opts) {
  const { analysis_id, workspace_id, project_id } = job.payload || {};
  const id = Number(analysis_id), workspaceId = Number(workspace_id), projectId = Number(project_id);
  const budgetMs = opts.budgetMs ?? SHEET_BUDGET_MS;
  const now = opts.now || Date.now;
  const started = now();
  const a = await one('SELECT * FROM field_plan_analyses WHERE id=? AND workspace_id=? AND project_id=?', [id, workspaceId, projectId]);
  if (!a || !['queued', 'running'].includes(a.status)) return { done: true, result: { skipped: a ? a.status : 'analysis gone' } };
  const measure = await one("SELECT id, totals, plan FROM field_measures WHERE id=? AND workspace_id=? AND project_id=? AND source='plan'", [a.measure_id, workspaceId, projectId]);
  if (!measure) return finishFailed(id, workspaceId, 'The plan was deleted.');
  const state = sheetsOf(a);
  const pages = await q('SELECT id, page_no, status, error, raster_key FROM field_plan_pages WHERE measure_id=? AND workspace_id=? ORDER BY page_no', [measure.id, workspaceId]);
  const byNo = new Map(pages.map(p => [Number(p.page_no), p]));
  if (state.requested.some(n => byNo.get(n)?.status === 'queued')) {
    if (Date.now() - new Date(a.updated_at).getTime() > STALE_MINUTES * 60000) return finishFailed(id, workspaceId, `The sheets were not ready after ${STALE_MINUTES} minutes.`);
    return { done: false, next: new Date(Date.now() + 30000) }; // the raster job is still drawing sheets
  }
  let input = Number(a.input_tokens || 0), output = Number(a.output_tokens || 0), model = a.model || null;
  if (a.status === 'queued') await q("UPDATE field_plan_analyses SET status='running' WHERE id=? AND workspace_id=?", [id, workspaceId]);
  const totals = () => ({ input_tokens: input, output_tokens: output, model, cost_micro: costMicro(model, input, output) });
  const count = r => { input += r?.usage?.input || 0; output += r?.usage?.output || 0; model = r?.model || model; };
  const client = clientOf();
  let readThisRun = 0, transportErrors = 0;
  let pdfBytes; // read once per run, only when a sheet is sent
  const pdfOf = async () => { if (pdfBytes === undefined) pdfBytes = await planPdf(measure, workspaceId, projectId); return pdfBytes; };
  // Stop starting new paid calls when this run's budget, the tick deadline or a shutdown says so; a call in flight is never cut. At least one unit per run.
  const yieldNow = () => now() - started >= budgetMs || (opts.deadline != null && Date.now() >= opts.deadline) || opts.shutdown?.aborted === true;
  for (const n of state.requested) {
    const prev = state.sheets[String(n)];
    if (prev?.attempted) { state.sheets[String(n)] = { ok: false, error: SENT_UNSAVED }; await save(id, workspaceId, state); continue; } // sent, no answer saved: never sent again
    if (prev) continue; // saved by an earlier run: never paid twice
    const page = byNo.get(n);
    if (!page) { state.sheets[String(n)] = { ok: false, skipped: true, error: 'This sheet is not in the plan.' }; await save(id, workspaceId, state); continue; }
    if (page.status === 'failed') { state.sheets[String(n)] = { ok: false, skipped: true, error: `The sheet image could not be made: ${page.error || 'unknown error'}` }; await save(id, workspaceId, state); continue; }
    if (readThisRun > 0 && yieldNow()) return { done: false, next: new Date() };
    const bytes = page.raster_key ? await files.readLocal(page.raster_key) : null;
    if (!bytes) { state.sheets[String(n)] = { ok: false, skipped: true, error: 'The sheet image is missing from storage.' }; await save(id, workspaceId, state); continue; }
    state.sheets[String(n)] = { attempted: true }; // saved BEFORE the call: if the answer is lost the sheet is failed on resume, not sent again
    await save(id, workspaceId, state);
    let res;
    try {
      const jpeg = await shrinkJpeg(bytes);
      const layer = await sheetText(await pdfOf(), n);
      res = await client.messages({ system: SHEET_SYSTEM, maxTokens: SHEET_TOKENS, outputSchema: SHEET_SCHEMA, messages: [{ role: 'user', content: [
        { type: 'text', text: `This is sheet ${n} of the PDF.${a.question ? ` The reader's question, for context only: ${a.question}` : ''}` },
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: Buffer.from(jpeg).toString('base64') } },
        ...(layer ? [{ type: 'text', text: layer }] : []),
        { type: 'text', text: 'Report what this sheet prints, in the exact JSON shape.' }] }] });
    } catch (e) {
      const c = classifyCallError(e);
      if (c.kind === 'other') { delete state.sheets[String(n)]; await save(id, workspaceId, state); throw e; } // not a Claude error (database, disk): the job engine retries; the ledger still blocks an identical request if one was sent
      if (c.usage) count({ usage: c.usage, model: c.model });
      if (c.kind === 'needs' || c.kind === 'cap') { delete state.sheets[String(n)]; await save(id, workspaceId, state, totals()); return finishFailed(id, workspaceId, c.message, totals()); } // nothing was sent: the sheet stays unread
      // refusal (billed), blocked and transport: this sheet is failed and is NOT sent again; the ledger holds an uncertain request and would refuse it anyway
      state.sheets[String(n)] = { ok: false, error: c.message };
      await save(id, workspaceId, state, totals());
      transportErrors = c.kind === 'transport' ? transportErrors + 1 : 0;
      if (transportErrors >= 2) return finishFailed(id, workspaceId, `Claude is not answering, so the run was stopped after two failed sheets. ${c.message}`, totals());
      continue;
    }
    readThisRun++; transportErrors = 0;
    count(res);
    if (res.stopReason === 'max_tokens') {
      state.sheets[String(n)] = { ok: false, error: `The answer for this sheet was cut off at the length limit (${SHEET_TOKENS} tokens), so it was not used.` };
    } else {
      const v = validateSheet(parseJsonLoose(res.text));
      state.sheets[String(n)] = v.ok ? { ok: true, result: v.value } : { ok: false, error: `The model's answer for this sheet was not accepted: ${v.error}.` };
    }
    await save(id, workspaceId, state, totals());
  }
  // every requested sheet is settled: merge the readable ones
  const read = state.requested.filter(n => state.sheets[String(n)]?.ok);
  const skipped = [
    ...state.requested.filter(n => !state.sheets[String(n)]?.ok).map(n => ({ sheet: n, reason: state.sheets[String(n)]?.error || 'not read' })),
    ...state.over_cap.map(n => ({ sheet: n, reason: `Over the ${MAX_SHEETS} sheet limit for one analysis.` })),
  ].sort((x, y) => x.sheet - y.sheet);
  if (!read.length) return finishFailed(id, workspaceId, 'No sheet could be read. Nothing was summarized.', totals());
  if (state.merge_attempted) return finishFailed(id, workspaceId, 'The summary request was sent earlier but no answer was saved. It may have been charged, so it is not sent again. "Make the summary again" sends it once more and charges again. The sheet-by-sheet results are saved.', totals());
  if (readThisRun > 0 && yieldNow()) return { done: false, next: new Date() }; // the merge is the longest call: start it in a fresh run
  state.merge_attempted = true; // saved BEFORE the call, for the same reason
  await save(id, workspaceId, state, totals());
  let res;
  try {
    const notes = read.map(n => ({ sheet: n, ...state.sheets[String(n)].result }));
    res = await client.messages({ system: MERGE_SYSTEM, maxTokens: MERGE_TOKENS, outputSchema: SUMMARY_SCHEMA, messages: [{ role: 'user', content: [{ type: 'text',
      text: `${a.question ? `The reader's question: ${a.question}\n\n` : ''}Notes from the sheets that were read (JSON):\n${JSON.stringify(notes)}${measuredContext(measure)}` }] }] });
  } catch (e) {
    const c = classifyCallError(e, 'summary');
    if (c.kind === 'other') { delete state.merge_attempted; await save(id, workspaceId, state); throw e; }
    if (c.usage) count({ usage: c.usage, model: c.model });
    if (c.kind === 'needs' || c.kind === 'cap') { delete state.merge_attempted; await save(id, workspaceId, state, totals()); }
    return finishFailed(id, workspaceId, `The summary could not be made: ${c.message} The sheet-by-sheet results are saved.`, totals());
  }
  count(res);
  const REDO = 'The sheet-by-sheet results are saved; "Make the summary again" does not read the sheets again.';
  if (res.stopReason === 'max_tokens') return finishFailed(id, workspaceId, `The summary was cut off at the length limit (${MERGE_TOKENS} tokens), so it was not used. ${REDO}`, totals());
  const v = validateSummary(parseJsonLoose(res.text), read);
  if (!v.ok) return finishFailed(id, workspaceId, `The summary was not accepted (${v.error}). ${REDO}`, totals());
  const summary = { ...verifySummary(v.value, state, { readerQuestion: a.question || '' }), analyzed_sheets: read, skipped_sheets: skipped };
  await save(id, workspaceId, state, { ...totals(), summary: JSON.stringify(summary), status: 'done', error: null });
  return { done: true, result: { status: 'done', sheets: read.length, skipped: skipped.length, dropped: summary.dropped } };
}
