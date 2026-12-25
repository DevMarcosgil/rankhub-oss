// Daily photo recap email (lane 6). No AI and no spend: counts + stale jobs + yesterday's photos grouped by job.
//   buildRecap(scope, { date, deps }) -> { subject, html, text, counts, ... }   date = the run day (YYYY-MM-DD, Eastern); recaps the day before.
//   sendRecap(scope, { date, to, deps }) -> { sent, ... } through src/integrations/mail.js
//   enqueueRecapDaily({ now }) queues one 'field/photo-recap-daily' job per opted-in project once it is 06:30 America/New_York.
// Opt-in: projects.settings JSON key `field.recap_email` = "a@x.com, b@y.com" | ["a@x.com"]. FIELD_RECAP_EMAILS (env, comma list)
// is NOT used: an env list cannot say which project it belongs to.
import { q, one } from '../db.js';
import { enqueue, registerJob } from '../jobs.js';
import { businessDay, businessTime } from './store.js';

export const RECAP_KEY = 'field.recap_email'; // legacy flat key (pre 2026-10-07); the Feed page writes settings.field.recap_email
// repair-05 (2026-10-07): the opt-in screen (photos-feed.js setRecap) nests the list under settings.field; the scheduler read
// the flat 'field.recap_email' key, so opting in never queued a recap. Read the nested shape first, the flat one as fallback.
export function recapRecipientsOf(settings) {
  let s = settings; if (typeof s === 'string') { try { s = JSON.parse(s); } catch { s = {}; } }
  const nested = s?.field?.recap_email;
  return (Array.isArray(nested) ? nested.length > 0 : nested != null) ? nested : s?.[RECAP_KEY];
}
export const RECAP_HOUR_MINUTE = '06:30';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export const addDays = (ymd, n) => { const d = new Date(`${ymd}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

async function resolveDeps(deps = {}) {
  let store = deps.store;
  if (!store) { const parts = []; for (const f of ['./photos.js']) { try { parts.push(await import(f)); } catch (e) { if (e.code !== 'ERR_MODULE_NOT_FOUND') throw e; } } store = Object.assign({}, ...parts); }
  return { store, mailer: deps.mailer || await import('../integrations/mail.js'), baseUrl: deps.baseUrl ?? process.env.APP_URL ?? '' };
}

export function recipientsOf(value) {
  const list = Array.isArray(value) ? value : String(value || '').split(/[,;\s]+/);
  return [...new Set(list.map((s) => String(s).trim()).filter((s) => /^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/.test(s)))];
}

export async function buildRecap(scope, { date, deps } = {}) {
  const { store, baseUrl } = await resolveDeps(deps);
  const runDay = date || businessDay().date;
  const day = addDays(runDay, -1);
  const rows = await store.photoCounts(scope, { from: day, to: day });
  const counts = rows.reduce((a, r) => ({ photos: a.photos + Number(r.photos || 0), videos: a.videos + Number(r.videos || 0), comments: a.comments + Number(r.comments || 0) }), { photos: 0, videos: 0, comments: 0 });
  const byUser = {};
  for (const r of rows) byUser[r.user ?? 'unknown'] = (byUser[r.user ?? 'unknown'] || 0) + Number(r.photos || 0) + Number(r.videos || 0);
  const stale = (await store.jobsWithoutRecentPhotos(scope, { days: 7 })) || [];
  const { items = [] } = (await store.listPhotos(scope, { from: day, to: day, limit: 200 })) || {};
  const groups = new Map();
  for (const p of items) { const k = p.job_code || p.job_id || 'No job'; (groups.get(k) || groups.set(k, []).get(k)).push(p); }
  const staleLabel = (j) => `${j.job_code || j.code || j.job_id || j.id}${j.customer || j.customer_name ? ` (${j.customer || j.customer_name})` : ''}`;
  const subject = `Photo recap ${day}: ${counts.photos} photo${counts.photos === 1 ? '' : 's'}, ${counts.videos} video${counts.videos === 1 ? '' : 's'}${stale.length ? `, ${stale.length} job${stale.length === 1 ? '' : 's'} without photos in 7 days` : ''}`;
  const link = (p) => (baseUrl ? `${baseUrl.replace(/\/$/, '')}/field/photo?id=${encodeURIComponent(p.id)}` : '');
  const aiPara = await recapAiFor(scope, day).catch(() => null); // r13-photos: the saved AI paragraph for this day, if any

  const text = [`Photo recap for ${day}`, '', `Photos ${counts.photos} | Videos ${counts.videos} | Comments ${counts.comments}`, ...(aiPara ? ['', `Summary (AI, check before acting): ${aiPara.body}`] : []),
    ...Object.entries(byUser).map(([u, n]) => `  ${u}: ${n}`), '',
    stale.length ? `Jobs with no photos in the last 7 days:\n${stale.map((j) => `  - ${staleLabel(j)}`).join('\n')}` : 'Every active job has a photo in the last 7 days.', '',
    ...[...groups].flatMap(([job, ps]) => [`${job} (${ps.length})`, ...ps.map((p) => `  - ${p.stage || 'other'}${p.caption ? `: ${p.caption}` : ''}${link(p) ? ` ${link(p)}` : ''}`), ''])].join('\n').trim();

  const html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:640px;margin:0 auto;color:#222">
<h2 style="margin:0 0 8px">Photo recap for ${esc(day)}</h2>
<p style="margin:0 0 16px"><b>${counts.photos}</b> photos, <b>${counts.videos}</b> videos, <b>${counts.comments}</b> comments</p>
${aiPara ? `<p style="margin:0 0 16px"><i>Summary (AI, check before acting):</i> ${esc(aiPara.body)}</p>` : ''}
${Object.keys(byUser).length ? `<ul>${Object.entries(byUser).map(([u, n]) => `<li>${esc(u)}: ${n}</li>`).join('')}</ul>` : ''}
<h3 style="margin:16px 0 4px">${stale.length ? 'No photos in the last 7 days' : 'Photo coverage'}</h3>
${stale.length ? `<ul>${stale.map((j) => `<li>${esc(staleLabel(j))}</li>`).join('')}</ul>` : '<p>Every active job has a photo in the last 7 days.</p>'}
${[...groups].map(([job, ps]) => `<h3 style="margin:16px 0 4px">${esc(job)} (${ps.length})</h3><ul>${ps.map((p) => `<li>${link(p) ? `<a href="${esc(link(p))}">` : ''}${esc(p.stage || 'other')}${p.caption ? `: ${esc(p.caption)}` : ''}${link(p) ? '</a>' : ''}</li>`).join('')}</ul>`).join('')}
</div>`;
  return { subject, html, text, day, counts, stale, jobs: groups.size, ai_summary: aiPara ? aiPara.body : null };
}

export async function sendRecap(scope, { date, to, deps } = {}) {
  const d = await resolveDeps(deps);
  const recipients = recipientsOf(to);
  if (!recipients.length) return { sent: false, skipped: 'no_recipients' };
  if (!d.mailer.isConfigured?.()) return { sent: false, state: 'needs', needs: d.mailer.needs?.() };
  const r = await buildRecap(scope, { date, deps: d });
  if (!r.counts.photos && !r.counts.videos && !r.stale.length) return { sent: false, skipped: 'nothing_to_report', day: r.day };
  const out = await d.mailer.sendMail({ to: recipients, subject: r.subject, html: r.html, text: r.text });
  if (out?.sent) await (await import('../crm/staff-alerts.js')).alertPhotoRecap(scope, { day: r.day }); // 262: off until switched on
  return { ...out, day: r.day, to: recipients };
}

// Queues today's recap for every project that opted in, once it is 06:30 Eastern. Safe to call every minute:
// one job per project per Eastern day (enqueue dedupes queued/running; finished runs are looked up in jobs).
let ranFor = null; // in-process guard: the Eastern date already fully enqueued by this process
export function resetRecapGuard() { ranFor = null; }
export async function enqueueRecapDaily({ now = new Date(), log = () => {}, deps = {} } = {}) {
  const d = { q, one, enqueue, ...deps };
  const out = { date: businessDay(now).date, enqueued: 0, existing: 0, skipped: 0 };
  if (businessTime(now).slice(11) < RECAP_HOUR_MINUTE) return { ...out, waiting: true };
  if (ranFor === out.date) return { ...out, already: true };
  try { await enqueueRecapForDate(out, log, d); ranFor = out.date; } catch (e) { log('warn', `enqueueRecapDaily ${out.date} failed: ${e.message}`); return { ...out, error: e.message }; }
  return out;
}
async function enqueueRecapForDate(out, log, d) {
  const projects = await d.q(`SELECT id, workspace_id, settings FROM projects WHERE JSON_EXTRACT(settings, '$.field.recap_email') IS NOT NULL OR JSON_EXTRACT(settings, '$."field.recap_email"') IS NOT NULL`);
  for (const p of projects) {
    let s = p.settings; if (typeof s === 'string') { try { s = JSON.parse(s); } catch { s = {}; } }
    if (!recipientsOf(recapRecipientsOf(s)).length) { out.skipped++; continue; }
    const key = `photo-recap:${p.id}:${out.date}`;
    if (await d.one('SELECT id FROM jobs WHERE type = "field/photo-recap-daily" AND JSON_EXTRACT(payload, "$.key") = ? LIMIT 1', [key])) { out.existing++; continue; }
    await d.enqueue('field/photo-recap-daily', { key, projectId: p.id, date: out.date }, { workspaceId: p.workspace_id, dedupe: true });
    out.enqueued++;
  }
  log('info', `enqueueRecapDaily ${out.date}: ${out.enqueued} queued, ${out.existing} existing, ${out.skipped} skipped`);
}

export const recapJobDeps = {};
registerJob('field/photo-recap-daily', async (job) => {
  const project = await one('SELECT id, workspace_id, settings FROM projects WHERE id = ? AND workspace_id = ?', [job.payload.projectId, job.workspace_id]);
  if (!project) return { done: true, result: { skipped: 'project gone' } };
  let s = project.settings; if (typeof s === 'string') { try { s = JSON.parse(s); } catch { s = {}; } }
  // r13-photos: an owner who opted in (projects.settings.field.recap_ai, monthly cap) gets the AI paragraph written first,
  // only when this recap will actually be emailed. Recipients, schedule and sending are unchanged.
  if (s?.field?.recap_ai?.on === true && recipientsOf(recapRecipientsOf(s)).length) {
    const mailer = recapJobDeps.mailer || await import('../integrations/mail.js');
    if (mailer.isConfigured?.()) {
      const { withContext } = await import('../context.js');
      const scope = { workspaceId: project.workspace_id, projectId: project.id };
      await withContext({ ...scope, allowPaid: true }, () => runRecapAi(scope, { day: addDays(job.payload.date || businessDay().date, -1), trigger: 'auto', deps: recapJobDeps })).catch(() => null);
    }
  }
  const result = await sendRecap({ workspaceId: project.workspace_id, projectId: project.id }, { date: job.payload.date, to: recapRecipientsOf(s), deps: recapJobDeps });
  return { done: true, result };
});

// ---- r13-photos ----
// Daily Recap AI summary (CC #77): an optional Claude paragraph on top of the recap. Two ways in, both explicit:
//   1. Run: the Feed page's "Write AI summary" button (a POST, its estimated cost shown first) for one day.
//   2. Opt-in: the owner turns on projects.settings.field.recap_ai = { on: true, cap_usd } with a monthly dollar cap;
//      the daily recap job then writes that day's paragraph before the email is built, never past the cap.
// One paragraph per project and day (field_recap_ai, migration 139): a second Run for the same day returns the saved
// one at no cost. The paragraph is written from the whole project's day, so an assigned-only login can neither run it
// nor see it. The email's recipients, schedule and sender do not change; a saved paragraph is added to its body.
export const RECAP_AI_DEFAULT_CAP = 2;
export const RECAP_AI_MAX_CAP = 50;
const settingsJson = v => { if (v && typeof v === 'object') return v; try { return v ? JSON.parse(v) : {}; } catch { return {}; } };
export async function recapAiSettings(scope) {
  const row = await one('SELECT settings FROM projects WHERE id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  const r = settingsJson(row?.settings)?.field?.recap_ai || {};
  const cap = Number(r.cap_usd);
  return { on: r.on === true, cap_usd: Number.isFinite(cap) && cap > 0 ? Math.min(cap, RECAP_AI_MAX_CAP) : RECAP_AI_DEFAULT_CAP };
}
// Owner-only (the caller checks). Other settings keys are kept.
export async function setRecapAi(scope, { on, cap_usd } = {}) {
  const cap = cap_usd == null || cap_usd === '' ? RECAP_AI_DEFAULT_CAP : Number(cap_usd);
  if (!Number.isFinite(cap) || cap <= 0 || cap > RECAP_AI_MAX_CAP) { const e = new Error(`Monthly cap must be between $0.01 and $${RECAP_AI_MAX_CAP}.`); e.crm = true; e.statusCode = 400; throw e; }
  const row = await one('SELECT settings FROM projects WHERE id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  if (!row) { const e = new Error('Project not found'); e.crm = true; e.statusCode = 404; throw e; }
  const s = settingsJson(row.settings);
  s.field = { ...(s.field && typeof s.field === 'object' ? s.field : {}), recap_ai: { on: on === true || ['1', 'true', 'on', 'yes'].includes(String(on).toLowerCase()), cap_usd: Math.round(cap * 100) / 100 } };
  await q('UPDATE projects SET settings=? WHERE id=? AND workspace_id=?', [JSON.stringify(s), scope.projectId, scope.workspaceId]);
  return recapAiSettings(scope);
}
export async function recapAiFor(scope, day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day || ''))) return null;
  return one('SELECT id, day, body, trigger_kind, cost_usd, created_at FROM field_recap_ai WHERE workspace_id=? AND project_id=? AND day=?', [scope.workspaceId, scope.projectId, day]);
}
export async function recapAiMonthSpend(scope, now = new Date()) {
  const start = `${businessDay(now).date.slice(0, 7)}-01`;
  const r = await one('SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM field_recap_ai WHERE workspace_id=? AND project_id=? AND day >= ?', [scope.workspaceId, scope.projectId, start]);
  return Number(r?.usd || 0);
}
// The facts the paragraph is written from (the same numbers the email shows). scope must be unrestricted.
export async function recapFacts(scope, day, deps) {
  const { store } = await resolveDeps(deps);
  const rows = await store.photoCounts(scope, { from: day, to: day });
  const counts = rows.reduce((a, r) => ({ photos: a.photos + Number(r.photos || 0), videos: a.videos + Number(r.videos || 0), comments: a.comments + Number(r.comments || 0) }), { photos: 0, videos: 0, comments: 0 });
  const stale = (await store.jobsWithoutRecentPhotos(scope, { days: 7 })) || [];
  const { items = [] } = (await store.listPhotos(scope, { from: day, to: day, limit: 200 })) || {};
  const lines = items.map(p => `${p.job_code || 'no job'} | ${p.stage || 'other'} | ${String(p.caption || '').slice(0, 160)}`);
  return { counts, stale: stale.length, lines, chars: lines.join('\n').length };
}
// trigger 'run' (a person pressed Run) or 'auto' (the opted-in daily job; refuses past the monthly cap).
export async function runRecapAi(scope, { day, trigger = 'run', deps = {} } = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day || ''))) { const e = new Error('Pick a day like 2026-10-05.'); e.crm = true; e.statusCode = 400; throw e; }
  const have = await recapAiFor(scope, day);
  if (have) return { state: 'ok', day, paragraph: have.body, cached: true, cost_usd: 0, row: have };
  const ai = deps.ai || await import('./photo-ai.js');
  const runs = deps.runs || await import('./photo-ai-runs.js');
  const base = { workspaceId: scope.workspaceId, projectId: scope.projectId };
  const facts = await recapFacts(base, day, deps);
  if (!facts.counts.photos && !facts.counts.videos && !facts.counts.comments) return { state: 'empty', day, message: `No photos, videos or comments on ${day}; nothing to summarize (no AI call).` };
  if (trigger === 'auto') {
    const set = await recapAiSettings(scope);
    if (!set.on) return { state: 'skipped', reason: 'off' };
    const est = ai.estimateCost('recap', { textChars: facts.chars });
    if (est.usd == null) return { state: 'skipped', reason: 'no_prices' };
    if ((await recapAiMonthSpend(scope)) + est.usd > set.cap_usd) return { state: 'skipped', reason: 'cap', cap_usd: set.cap_usd };
  }
  const out = await runs.runMetered(() => ai.recapParagraph(base, { day, counts: facts.counts, lines: facts.lines, stale: facts.stale, ...(deps.client ? { deps: { client: deps.client, store: {} } } : {}) }));
  if (out.state === 'needs') return out;
  const cost = ai.usageCost(out.usage);
  await q('INSERT IGNORE INTO field_recap_ai (workspace_id, project_id, day, body, trigger_kind, ai_model, ai_input_tokens, ai_output_tokens, cost_usd, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, day, out.text, trigger === 'auto' ? 'auto' : 'run', out.usage?.model || null, out.usage?.input ?? null, out.usage?.output ?? null, cost == null ? null : Math.round(cost * 10000) / 10000, scope.userId ?? null]);
  const row = await recapAiFor(scope, day);
  return { state: 'ok', day, paragraph: row?.body || out.text, cached: false, cost_usd: cost, usage: out.usage, row };
}
// ---- end r13-photos ----
