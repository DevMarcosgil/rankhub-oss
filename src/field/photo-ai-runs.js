// src/field/photo-ai-runs.js — the Run layer between the Photo AI buttons and src/field/photo-ai.js (r6 photoai,
// 2026-10-05). photo-ai.js stays a pure library (tests inject store + client); this file adds what a button press
// needs: the permission check, the saved result, and a plain error instead of a 500 when the budget or the provider
// says no. Every function is called only from a POST (an explicit Run): the metered client refuses otherwise.
//   caption          -> the photo's caption (caption_source 'ai'); 'own' rule: your photo with jobs.view, else jobs.edit
//   summary          -> a draft Photo Report "Photo summary (AI)" with the photos it read          (jobs.edit)
//   daily_log, progress_recap, walkthrough -> the draft report photo-ai.js already writes            (jobs.edit)
//   translate        -> a field_ai_translations row (caption, report body or typed text)            (jobs.view)
// Results carry usage tokens and, when prices are set, the dollar cost of the run (the page shows it to money.view only).
import { q, one } from '../db.js';
import { fail, idOf } from '../crm/store.js';
import { requireJobAccess, requirePhotoAccess, visibleJobIds } from './job-access.js'; // BUG-002
import * as ai from './photo-ai.js';
import * as photos from './photos.js';
import * as reports from './photo-reports.js';
import * as team from './team.js';

export const TRANSLATE_LANGS = { es: 'Spanish', en: 'English' };
export const SOURCE_KINDS = ['caption', 'report', 'text'];
const PROVIDER_CODES = new Set(['cap_reached', 'global_cap_reached', 'spend_request_exists', 'timeout', 'network', 'refusal', 'empty_ai_reply', 'tool_loop_limit']);

// Budget, provider and network refusals become a crm error the page shows; anything else still throws.
async function metered(fn) {
  try {
    const out = await fn();
    return out;
  } catch (e) {
    if (e.crm) throw e;
    if (PROVIDER_CODES.has(e.code) || (typeof e.code === 'number' && e.code >= 400)) {
      const status = ['cap_reached', 'global_cap_reached'].includes(e.code) ? 402 : e.code === 'spend_request_exists' ? 409 : 502;
      fail(status, `AI run stopped: ${String(e.message || e.code).slice(0, 300)}`);
    }
    throw e;
  }
}
// r9 (#104 blocker): metered() keeps the budget's own words ("Monthly data cap reached ($5.00 ...)") so the owner
// knows what stopped the run; the page/JSON shows that text only to a viewer who may see AI cost (seesAiCost in
// src/tools/field-photo-ai.js: money.view AND the Simple-mode price rule). Everyone else gets the amounts masked.
export const aiErrorText = (msg, see) => (see ? String(msg ?? '') : team.maskMoneyText(msg));
// The same budget/provider -> plain error mapping for an AI call that is not one of the run* functions (Copy text).
export const runMetered = fn => metered(fn);
const withCost = (out) => (out && out.state !== 'needs' ? { ...out, cost_usd: ai.usageCost(out.usage || { input: out.ai_input_tokens, output: out.ai_output_tokens }) } : out);
const ymd = v => { const s = String(v || '').trim(); if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) fail(400, 'Dates must look like 2026-10-04'); return s; };
function idList(v, max = ai.MAX_PHOTOS) {
  const list = [].concat(v ?? []).flatMap(x => String(x).split(',')).map(x => x.trim()).filter(Boolean).map(x => String(idOf(x, 'Photo')));
  const uniq = [...new Set(list)];
  if (uniq.length > max) fail(400, `At most ${max} photos per AI call (got ${uniq.length}).`);
  return uniq;
}
async function ownJob(scope, jobId) {
  const j = await one('SELECT id, job_code FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [idOf(jobId, 'Job'), scope.workspaceId, scope.projectId]);
  if (!j) fail(404, 'Job not found');
  await requireJobAccess(scope, j.id); // BUG-002: assigned-only roles
  return j;
}
// The job's newest photos (not videos, not trashed), at most MAX_PHOTOS, newest first.
export async function jobPhotoIds(scope, jobId) {
  const { items } = await photos.listPhotos(scope, { job_id: jobId, kind: 'photo', limit: ai.MAX_PHOTOS });
  return items.map(p => String(p.id));
}

export async function runCaption(scope, { photo_id }) {
  const id = idOf(photo_id, 'Photo');
  await photos.requireOwnOrEdit(scope, id, 'Captioning this photo');
  return withCost(await metered(() => ai.captionPhoto(scope, { photo_id: id })));
}

export async function runSummary(scope, { job_id, photo_ids }) {
  await team.requirePerm(scope, 'jobs.edit', 'An AI photo summary');
  const job = job_id ? await ownJob(scope, job_id) : null;
  let ids = idList(photo_ids);
  if (!ids.length && job) ids = await jobPhotoIds(scope, job.id);
  if (!ids.length) fail(400, 'Pick at least one photo.');
  for (const id of ids) await requirePhotoAccess(scope, id); // r11: before any AI spend
  const out = await metered(() => ai.summarizePhotos(scope, { photo_ids: ids }));
  if (out.state === 'needs') return out;
  const report = await reports.createReport(scope, { job_id: job?.id ?? null, kind: 'photo_report', title: `Photo summary (AI) ${new Date().toISOString().slice(0, 10)}`, body_md: out.summary_md, photo_ids: ids,
    ai_model: out.usage?.model || null, ai_input_tokens: out.usage?.input ?? null, ai_output_tokens: out.usage?.output ?? null, created_by: scope.userId ?? null });
  return withCost({ ...report, usage: out.usage });
}

export async function runDailyLog(scope, { job_id, for_date }) {
  await team.requirePerm(scope, 'jobs.edit', 'An AI daily log');
  const job = await ownJob(scope, job_id);
  return withCost(await metered(() => ai.dailyLog(scope, { job_id: String(job.id), for_date: ymd(for_date) })));
}

export async function runProgressRecap(scope, { job_id, from, to }) {
  await team.requirePerm(scope, 'jobs.edit', 'An AI progress recap');
  const job = await ownJob(scope, job_id);
  const a = ymd(from); const b = ymd(to);
  if (a > b) fail(400, 'The start date is after the end date.');
  return withCost(await metered(() => ai.progressRecap(scope, { job_id: String(job.id), from: a, to: b })));
}

export async function runWalkthrough(scope, { job_id, transcript, photo_ids }) {
  await team.requirePerm(scope, 'jobs.edit', 'An AI walkthrough note');
  const job = await ownJob(scope, job_id);
  const text = String(transcript ?? '').trim();
  if (!text) fail(400, 'Paste or dictate the walkthrough first.');
  if (text.length > 20000) fail(400, 'The walkthrough is over 20,000 characters.');
  const ids = idList(photo_ids);
  if (ids.length) {
    const rows = await q('SELECT id FROM field_photos WHERE workspace_id=? AND project_id=? AND job_id=? AND deleted_at IS NULL AND kind=? AND id IN (' + ids.map(() => '?').join(',') + ')', [scope.workspaceId, scope.projectId, job.id, 'photo', ...ids]);
    if (rows.length !== ids.length) fail(404, 'One of the selected photos is unavailable on this job.');
  }
  return withCost(await metered(() => ai.walkthroughNote(scope, { job_id: String(job.id), transcript: text, photo_ids: ids })));
}

// source: 'caption' (source_id = photo id), 'report' (source_id = report id) or 'text' (text typed on the page).
export async function sourceText(scope, { source, source_id, text }) {
  const kind = SOURCE_KINDS.includes(String(source)) ? String(source) : 'text';
  if (kind === 'caption') { const p = await photos.readPhoto(scope, idOf(source_id, 'Photo')); if (!p) fail(404, 'Photo not found'); if (!String(p.caption || '').trim()) fail(400, 'This photo has no caption to translate.'); return { kind, id: Number(p.id), text: p.caption }; }
  if (kind === 'report') { const r = await reports.readReport(scope, source_id); if (!String(r.body_md || '').trim()) fail(400, 'This report has no text to translate.'); return { kind, id: Number(r.id), text: r.body_md }; }
  return { kind, id: null, text: String(text ?? '') };
}
export async function runTranslate(scope, input) {
  await team.requirePerm(scope, 'jobs.view', 'Translating');
  const to = String(input.to || '');
  if (!Object.hasOwn(TRANSLATE_LANGS, to)) fail(400, "Pick a language: 'es' (Spanish) or 'en' (English).");
  const src = await sourceText(scope, input);
  if (!src.text.trim()) fail(400, 'Nothing to translate.');
  if (src.text.length > 5000) fail(400, 'Text is over 5,000 characters; translate a shorter part.');
  const out = await metered(() => ai.translate(scope, { text: src.text, to }));
  if (out.state === 'needs') return out;
  const r = await q('INSERT INTO field_ai_translations (workspace_id, project_id, source_kind, source_id, lang, source_text, body, ai_model, ai_input_tokens, ai_output_tokens, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, src.kind, src.id, to, src.text, String(out.text || ''), out.usage?.model || null, out.usage?.input ?? null, out.usage?.output ?? null, scope.userId ?? null]);
  return withCost({ id: Number(r.insertId), source_kind: src.kind, source_id: src.id, lang: to, text: out.text, usage: out.usage });
}
export async function listTranslations(scope, { source, source_id, limit = 20 } = {}) {
  const n = Math.max(1, Math.min(100, Number(limit) || 20));
  const where = ['workspace_id=?', 'project_id=?']; const args = [scope.workspaceId, scope.projectId];
  if (source) { where.push('source_kind=?'); args.push(String(source)); }
  if (source_id != null && source_id !== '') { where.push('source_id=?'); args.push(Number(source_id)); }
  if (await visibleJobIds(scope)) { where.push('created_by=?'); args.push(scope.userId); } // r11: assigned-only roles list their own translations
  const rows = await q(`SELECT id, source_kind, source_id, lang, source_text, body, ai_model, ai_input_tokens, ai_output_tokens, created_by, created_at FROM field_ai_translations WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ${n}`, args);
  if (await team.can(scope, 'money.view')) return rows;
  // r13 review: a translation saved by a money.view login keeps its amounts; mask them for this viewer at read time.
  return rows.map(r => ({ ...r, source_text: team.maskMoneyText(r.source_text), body: team.maskMoneyText(r.body) }));
}

// ---- r13-photos ----
// Comment translation (CC #82): a photo comment (source 'comment') or a job thread note (source 'note', Job Log kinds
// note / work_order only; never a commission line) into Spanish or English, on demand. Each result is cached in
// field_ai_translations: the same text in the same language comes back from the table (cached: true, no call, no cost).
// A role without money.view has amounts masked BEFORE the text leaves for the model, so a translation never shows money
// the original hid. jobs.view; assigned-only roles reach only comments/notes on jobs they may see (404 otherwise).
export const THREAD_KINDS = new Set(['note', 'work_order']);
async function commentSource(scope, kind, id, see) {
  if (kind === 'comment') {
    const c = await one('SELECT c.id, c.photo_id, c.body, p.deleted_at FROM field_photo_comments c JOIN field_photos p ON p.id=c.photo_id AND p.workspace_id=c.workspace_id WHERE c.id=? AND c.workspace_id=? AND c.project_id=?', [idOf(id, 'Comment'), scope.workspaceId, scope.projectId]);
    if (!c) fail(404, 'Comment not found');
    await requirePhotoAccess(scope, c.photo_id);
    if (c.deleted_at) fail(404, 'Comment not found');
    return { kind, id: Number(c.id), text: see ? String(c.body || '') : team.maskMoneyText(c.body) };
  }
  const l = await one('SELECT id, job_id, kind, said FROM field_log WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Note'), scope.workspaceId, scope.projectId]);
  if (!l || !THREAD_KINDS.has(l.kind) || l.job_id == null) fail(404, 'Note not found');
  await requireJobAccess(scope, l.job_id, 'Note not found');
  return { kind: 'note', id: Number(l.id), text: see ? String(l.said || '') : team.maskMoneyText(l.said) };
}
export async function cachedTranslation(scope, { kind, id, lang, text }) {
  return one('SELECT id, body, lang, created_at FROM field_ai_translations WHERE workspace_id=? AND project_id=? AND source_kind=? AND source_id=? AND lang=? AND source_text=? ORDER BY id DESC LIMIT 1',
    [scope.workspaceId, scope.projectId, kind, id, lang, text]);
}
export async function runCommentTranslate(scope, { source = 'comment', id, to } = {}) {
  await team.requirePerm(scope, 'jobs.view', 'Translating');
  if (!Object.hasOwn(TRANSLATE_LANGS, String(to || ''))) fail(400, "Pick a language: 'es' (Spanish) or 'en' (English).");
  const kind = source === 'note' ? 'note' : 'comment';
  const see = await team.can(scope, 'money.view');
  const src = await commentSource(scope, kind, id, see);
  if (!src.text.trim()) fail(400, 'Nothing to translate.');
  if (src.text.length > 5000) fail(400, 'Text is over 5,000 characters.');
  const hit = await cachedTranslation(scope, { kind, id: src.id, lang: to, text: src.text });
  const seen = t => (see ? String(t ?? '') : team.maskMoneyText(t)); // the input is already masked; belt and braces
  if (hit) return { id: Number(hit.id), source_kind: kind, source_id: src.id, lang: to, text: seen(hit.body), cached: true, cost_usd: 0 };
  const out = await metered(() => ai.translate(scope, { text: src.text, to }));
  if (out.state === 'needs') return out;
  const r = await q('INSERT INTO field_ai_translations (workspace_id, project_id, source_kind, source_id, lang, source_text, body, ai_model, ai_input_tokens, ai_output_tokens, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, kind, src.id, to, src.text, String(out.text || ''), out.usage?.model || null, out.usage?.input ?? null, out.usage?.output ?? null, scope.userId ?? null]);
  return withCost({ id: Number(r.insertId), source_kind: kind, source_id: src.id, lang: to, text: seen(out.text), cached: false, usage: out.usage });
}
// The saved translations for a set of comments / notes (shown under each one), newest per language. Masked at READ time
// for a viewer without money.view (r13 review: a translation an owner saved keeps its amounts in the table).
// moneyView: false forces masking (the caller's own rule); it never unmasks for a viewer without money.view.
export async function translationsFor(scope, kind, ids, { moneyView } = {}) {
  const list = [...new Set([].concat(ids || []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
  if (!list.length) return new Map();
  const rows = await q(`SELECT source_id, lang, body FROM field_ai_translations WHERE workspace_id=? AND project_id=? AND source_kind=? AND source_id IN (${list.map(() => '?').join(',')}) ORDER BY id DESC`, [scope.workspaceId, scope.projectId, kind, ...list]);
  const see = moneyView !== false && await team.can(scope, 'money.view');
  const by = new Map();
  for (const r of rows) { const k = Number(r.source_id); if (!by.has(k)) by.set(k, {}); if (!by.get(k)[r.lang]) by.get(k)[r.lang] = see ? String(r.body ?? '') : team.maskMoneyText(r.body); }
  return by;
}

// AI checklists and to-dos (CC #83/#84). runProposal reads the job's photos (thumbnails) and its notes, asks the model
// for items and SAVES ONLY THE PROPOSAL (field_ai_proposals). Nothing reaches a checklist or a task until a person
// presses Confirm on the read-back cards: confirmProposal() then makes them through the existing tool handlers
// (src/api/tools.js runTool -> field/job 'add-checklist' / 'add-task'), so their own permission, assigned-only,
// Job Log and notification rules apply unchanged. jobs.edit for both (a crew cannot write).
export const PROPOSAL_PHOTOS = 20;
const jsonList = v => { if (Array.isArray(v)) return v; try { const a = JSON.parse(v); return Array.isArray(a) ? a : []; } catch { return []; } };
const proposalOut = r => (r ? { ...r, id: Number(r.id), job_id: Number(r.job_id), items: jsonList(r.items), photo_ids: jsonList(r.photo_ids), result: r.result ? (() => { try { return JSON.parse(r.result); } catch { return null; } })() : null } : r);
// r13 review: a proposal made by a money.view login is stored with its amounts; mask them at READ time for a viewer
// without money.view (items and the confirm result). A confirm by such a viewer makes what they were shown.
const maskProposal = (p, see) => {
  if (see || !p) return p;
  const m = t => team.maskMoneyText(t);
  const res = p.result && typeof p.result === 'object'
    ? { ...p.result, made: [].concat(p.result.made || []).map(x => ({ ...x, text: m(x?.text) })), failed: [].concat(p.result.failed || []).map(x => ({ ...x, text: m(x?.text), error: m(x?.error) })) }
    : p.result;
  return { ...p, items: p.items.map(x => m(x)), result: res };
};
export async function jobNotes(scope, jobId, see) {
  const rows = await q("SELECT id, said, created_at FROM field_log WHERE workspace_id=? AND project_id=? AND job_id=? AND kind IN ('note','work_order') ORDER BY id DESC LIMIT 40", [scope.workspaceId, scope.projectId, Number(jobId)]);
  return rows.map(r => ({ id: Number(r.id), said: see ? String(r.said || '') : team.maskMoneyText(r.said), created_at: r.created_at })); // live check 10/12: the thread needs the time
}
export async function runProposal(scope, { job_id, kind, photo_ids } = {}) {
  await team.requirePerm(scope, 'jobs.edit', 'AI checklist and to-do suggestions');
  if (!ai.PROPOSAL_KINDS.includes(String(kind))) fail(400, "Pick 'checklist' or 'tasks'.");
  const job = await ownJob(scope, job_id);
  let ids = idList(photo_ids, PROPOSAL_PHOTOS);
  if (!ids.length) ids = (await photos.listPhotos(scope, { job_id: job.id, kind: 'photo', limit: PROPOSAL_PHOTOS })).items.map(p => String(p.id));
  const picked = [];
  for (const id of ids) { const p = await photos.readPhoto(scope, id); if (Number(p.job_id) === Number(job.id) && !p.deleted_at && p.kind === 'photo') picked.push(p); } // r11: access before any spend
  const see = await team.can(scope, 'money.view');
  const notes = (await jobNotes(scope, job.id, see)).map(n => n.said);
  const out = await metered(() => ai.proposeItems(scope, { kind, photos: picked, notes, job_label: job.job_code }));
  if (out.state === 'needs') return out;
  const items = out.items.map(text => (see ? text : team.maskMoneyText(text)));
  const r = await q('INSERT INTO field_ai_proposals (workspace_id, project_id, job_id, kind, items, photo_ids, ai_model, ai_input_tokens, ai_output_tokens, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, job.id, kind, JSON.stringify(items), JSON.stringify(picked.map(p => Number(p.id))), out.usage?.model || null, out.usage?.input ?? null, out.usage?.output ?? null, scope.userId ?? null]);
  return withCost({ ...(await readProposal(scope, r.insertId)), usage: out.usage });
}
export async function readProposal(scope, id) {
  const r = await one('SELECT * FROM field_ai_proposals WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Proposal'), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Suggestion not found');
  await requireJobAccess(scope, r.job_id, 'Suggestion not found');
  return maskProposal(proposalOut(r), await team.can(scope, 'money.view'));
}
export async function listProposals(scope, jobId, { status = 'proposed', limit = 10 } = {}) {
  await requireJobAccess(scope, jobId);
  const rows = await q(`SELECT * FROM field_ai_proposals WHERE workspace_id=? AND project_id=? AND job_id=? AND status=? ORDER BY id DESC LIMIT ${Math.max(1, Math.min(50, Number(limit) || 10))}`, [scope.workspaceId, scope.projectId, Number(jobId), status]);
  const see = await team.can(scope, 'money.view');
  return rows.map(r => maskProposal(proposalOut(r), see));
}
// picks: the item indexes the person kept (all when omitted); texts: their edited wording, index-aligned (optional).
// auth: the request's auth ({ user, workspace }) for runTool. Returns { made, failed, proposal }.
export async function confirmProposal(scope, { id, picks, texts, checklist_name, save_template, template_name, auth } = {}, { runTool } = {}) {
  await team.requirePerm(scope, 'jobs.edit', 'Confirming AI suggestions');
  const p = await readProposal(scope, id);
  if (p.status !== 'proposed') fail(409, 'These suggestions were already confirmed or dismissed.');
  const edited = [].concat(texts ?? []);
  const keep = picks == null || picks === '' ? p.items.map((_, i) => i) : [...new Set([].concat(picks).flatMap(v => String(v).split(',')).map(v => Number(v.trim())).filter(n => Number.isInteger(n) && n >= 0 && n < p.items.length))];
  const chosen = keep.map(i => String((edited[i] != null && String(edited[i]).trim()) || p.items[i]).trim().slice(0, 160)).filter(Boolean);
  if (!chosen.length) fail(400, 'Tick at least one suggestion to confirm, or dismiss them.');
  if (!auth?.user || !auth?.workspace) fail(400, 'A signed-in person must confirm.');
  const run = runTool || (await import('../api/tools.js')).runTool;
  const call = async (args) => {
    const r = await run({ auth, toolkit: 'field', slug: 'job', args: { project: scope.projectId, run: true, ...args } });
    const b = r.body || {};
    const err = r.status >= 400 ? (b.message || b.error) : (b.error || (Number(b.statusCode) >= 400 ? b.flash || b.message || 'refused' : null) || (b.state === 'error' ? b.message || 'failed' : null));
    return err ? { ok: false, error: String(err).slice(0, 300) } : { ok: true };
  };
  const made = []; const failed = [];
  let template = null;
  if (p.kind === 'checklist') {
    const name = String(checklist_name || '').trim().slice(0, 120) || `AI checklist ${new Date().toISOString().slice(0, 10)}`;
    const r = await call({ action: 'add-checklist', job_id: p.job_id, name, item_text: chosen });
    if (r.ok) made.push(...chosen.map(text => ({ kind: 'checklist_item', text }))); else failed.push({ text: name, error: r.error });
    // CompanyCam completion (2026-11-29): "Checklist templates built with the Assistant" — the same
    // confirmed items can also land as a reusable checklist template (source 'ai'), so a good
    // AI-built list becomes the standard for the next job instead of a one-off.
    if (r.ok && (save_template === true || save_template === '1' || save_template === 'on')) {
      try {
        const store = await import('./store.js');
        template = await store.createTemplate(scope, { name: String(template_name || '').trim().slice(0, 120) || name, items: chosen, source: 'ai' });
      } catch (e) { failed.push({ text: 'Save as template', error: String(e.message || e).slice(0, 300) }); }
    }
  } else {
    for (const text of chosen) {
      const r = await call({ action: 'add-task', job_id: p.job_id, title: text.slice(0, 160) });
      if (r.ok) made.push({ kind: 'task', text }); else failed.push({ text, error: r.error });
    }
  }
  if (made.length) await q("UPDATE field_ai_proposals SET status='confirmed', result=?, confirmed_by=?, confirmed_at=NOW(3) WHERE id=? AND status='proposed'", [JSON.stringify({ made, failed, template }), scope.userId ?? null, p.id]);
  return { made, failed, template, proposal: await readProposal(scope, p.id) };
}
export async function dismissProposal(scope, { id } = {}) {
  await team.requirePerm(scope, 'jobs.edit', 'Dismissing AI suggestions');
  const p = await readProposal(scope, id);
  await q("UPDATE field_ai_proposals SET status='dismissed', confirmed_by=?, confirmed_at=NOW(3) WHERE id=? AND status='proposed'", [scope.userId ?? null, p.id]);
  return readProposal(scope, p.id);
}


// ---- CompanyCam completion (2026-11-29): AI credits + AI tracking for the field lane ----
// The workspace AI plan and monthly cap live in src/ai/llm.js (settings + the crm_ai_usage ledger +
// usageReport with cap_cents / cap_used_pct). The field lane records its own runs in three tables;
// this rolls them into one month view for the Photo AI page: what ran, how many tokens, what it
// cost, and how much of the monthly cap (the "credits") is left. Nothing here spends or charges.
const safeAgg = async (sql, args) => { try { return await one(sql, args); } catch (e) { if (e.code === 'ER_NO_SUCH_TABLE') return null; throw e; } };
export async function aiUsage(scope, { month } = {}) {
  const llm = await import('../ai/llm.js');
  const from = llm.monthStart(month);
  const to = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1));
  const W = scope.workspaceId, P = scope.projectId;
  const [report, drafts, proposals, translations] = await Promise.all([
    llm.usageReport(scope, month).catch(() => null),
    safeAgg("SELECT COUNT(*) AS runs, COALESCE(SUM(cost_usd),0) AS cost_usd, COALESCE(SUM(input_tokens),0) AS input_tokens, COALESCE(SUM(output_tokens),0) AS output_tokens FROM field_proposal_ai_runs WHERE workspace_id=? AND project_id=? AND status='done' AND created_at>=? AND created_at<?", [W, P, from, to]),
    safeAgg("SELECT COUNT(*) AS runs, COALESCE(SUM(ai_input_tokens),0) AS input_tokens, COALESCE(SUM(ai_output_tokens),0) AS output_tokens FROM field_ai_proposals WHERE workspace_id=? AND project_id=? AND created_at>=? AND created_at<?", [W, P, from, to]),
    safeAgg("SELECT COUNT(*) AS runs, COALESCE(SUM(ai_input_tokens),0) AS input_tokens, COALESCE(SUM(ai_output_tokens),0) AS output_tokens FROM field_ai_translations WHERE workspace_id=? AND project_id=? AND created_at>=? AND created_at<?", [W, P, from, to]),
  ]);
  const n = (r, k) => (r ? Number(r[k]) || 0 : 0);
  const fieldRuns = [
    { kind: 'proposal drafts', runs: n(drafts, 'runs'), input_tokens: n(drafts, 'input_tokens'), output_tokens: n(drafts, 'output_tokens'), cost_usd: drafts ? Number(drafts.cost_usd) || 0 : null },
    { kind: 'checklist / to-do suggestions', runs: n(proposals, 'runs'), input_tokens: n(proposals, 'input_tokens'), output_tokens: n(proposals, 'output_tokens'), cost_usd: null },
    { kind: 'translations', runs: n(translations, 'runs'), input_tokens: n(translations, 'input_tokens'), output_tokens: n(translations, 'output_tokens'), cost_usd: null },
  ];
  const settings = report?.settings || null;
  const capCents = report?.cap_cents ?? null;
  const usedCents = report ? Math.round((Number(report.cost_micro) || 0) / 10000) : null;
  return {
    month: from.toISOString().slice(0, 7),
    plan: settings?.plan || null, plan_label: settings ? (llm.PLAN_LABELS[settings.plan] || settings.plan) : null,
    ai_enabled: settings ? !!Number(settings.enabled) : null,
    workspace: report ? { calls: report.calls, input_tokens: report.input_tokens, output_tokens: report.output_tokens, cost_cents: usedCents, failed: report.failed } : null,
    cap: capCents == null ? null : { cap_cents: capCents, used_cents: usedCents, remaining_cents: Math.max(0, capCents - (usedCents || 0)), used_pct: report.cap_used_pct },
    field: fieldRuns,
    field_totals: { runs: fieldRuns.reduce((a, r) => a + r.runs, 0), input_tokens: fieldRuns.reduce((a, r) => a + r.input_tokens, 0), output_tokens: fieldRuns.reduce((a, r) => a + r.output_tokens, 0) },
  };
}
// ---- end r13-photos ----
