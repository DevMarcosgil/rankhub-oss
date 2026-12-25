// Daily scheduler for rank checks. server.js calls enqueueDaily() from its cron (any time of
// day, any number of times): one rank_check per project per UTC day, dedupe key
// 'rank:<projectId>:<yyyy-mm-dd>'. Projects with no keywords are skipped, so nothing is spent
// on an empty project. Returns { date, enqueued, skipped, existing }.
import { q, one } from '../db.js';
import { enqueue } from '../jobs.js';
import { todayUtc } from './rank_check.js';
import { PLANS } from '../plans.js';
import { pageLimitFor } from '../engines/crawler.js';
import './site_audit.js'; // registers the site_audit job handler
import { DEFAULT_ENGINE_KEYS, engineStatus } from './ai_run.js'; // registers the ai_run job handler

export async function enqueueDaily({ date = todayUtc(), log = () => {} } = {}) {
  const out = { date, enqueued: 0, skipped: 0, existing: 0, jobIds: [] };
  const projects = await q('SELECT p.id, p.workspace_id, p.settings, w.plan, (SELECT COUNT(*) FROM keywords k WHERE k.project_id = p.id) AS kw FROM projects p JOIN workspaces w ON w.id = p.workspace_id ORDER BY p.id');
  for (const p of projects) {
    let settings = p.settings;
    if (typeof settings === 'string') { try { settings = JSON.parse(settings); } catch { settings = {}; } }
    const cadence = settings?.rank_schedule || (p.plan === 'internal' ? 'daily' : 'off');
    // Customer schedules are paid and opt-in. Merely adding keywords must not
    // start daily provider spending. Weekly runs use Monday in UTC.
    if (!['daily', 'weekly'].includes(cadence) || (cadence === 'weekly' && new Date(`${date}T00:00:00Z`).getUTCDay() !== 1)) { out.skipped++; continue; }
    if (Number(p.kw) === 0) { out.skipped++; continue; }
    const key = `rank:${p.id}:${date}`;
    // enqueue()'s dedupe only looks at queued/running; a run that already finished today must not repeat.
    const done = await one('SELECT id FROM jobs WHERE type = "rank_check" AND JSON_EXTRACT(payload, "$.key") = ? LIMIT 1', [key]);
    if (done) { out.existing++; continue; }
    const id = await enqueue('rank_check', { key, projectId: p.id, runDate: date }, { workspaceId: p.workspace_id, dedupe: true });
    out.enqueued++;
    out.jobIds.push(id);
  }
  log('info', `enqueueDaily ${date}: ${out.enqueued} queued, ${out.existing} already existed, ${out.skipped} projects without keywords`);
  return out;
}

// ---------- Site Audit schedule (lane S1) ----------
// A re-crawl per project: settings.audit_schedule = 'daily' | 'weekly' | 'off'. Customers default to off (like rank checks;
// the crawl costs us nothing but server time, so a customer turns it on); the internal plan defaults to weekly.
// "Due" means no crawl of any kind started within the window, so a worker that was down on Monday catches up on Tuesday
// instead of skipping the week, and a manual crawl just before does not trigger a second one. Dedupe key audit:<projectId>
// is shared with the manual Run, so a crawl already queued or running is never doubled.
export const AUDIT_WINDOW_HOURS = { daily: 20, weekly: 6 * 24 + 12 };

export async function enqueueAuditSchedules({ now = new Date(), log = () => {} } = {}) {
  const out = { enqueued: 0, skipped: 0, due: 0, jobIds: [] };
  const projects = await q('SELECT p.id, p.workspace_id, p.settings, w.plan, (SELECT MAX(c.started_at) FROM crawls c WHERE c.project_id = p.id) AS last_crawl FROM projects p JOIN workspaces w ON w.id = p.workspace_id ORDER BY p.id');
  for (const p of projects) {
    let settings = p.settings;
    if (typeof settings === 'string') { try { settings = JSON.parse(settings); } catch { settings = {}; } }
    const cadence = settings?.audit_schedule || (p.plan === 'internal' ? 'weekly' : 'off');
    const hours = AUDIT_WINDOW_HOURS[cadence];
    if (!hours) { out.skipped++; continue; }
    if (p.last_crawl && now.getTime() - new Date(p.last_crawl).getTime() < hours * 3600 * 1000) { out.skipped++; continue; }
    out.due++;
    const pageLimit = pageLimitFor(PLANS[p.plan] || PLANS.free);
    const id = await enqueue('site_audit', { key: `audit:${p.id}`, projectId: p.id, pageLimit, trigger: 'scheduled' }, { workspaceId: p.workspace_id, dedupe: true });
    out.enqueued++;
    out.jobIds.push(id);
  }
  log('info', `enqueueAuditSchedules: ${out.enqueued} due crawls queued, ${out.skipped} projects not due or off`);
  return out;
}

// ---------- AI prompt panel schedule (AISEO-062 / AISEO-195) ----------
// The fixed buyer-prompt panel: a project's saved LOCAL prompt set (ai_prompts, prompt_set
// 'local', active) run on the default engines on a cadence, so Share of Model is a trend and not
// a snapshot. settings.ai_panel_schedule = 'weekly' | 'off'. OFF by default for every plan —
// a run spends real provider money (DataForSEO AI Optimization per answer), so the owner turns
// it on explicitly on AI > Brand Performance, where the weekly cost is quoted from the same
// localQuote the manual Run uses. "Due" mirrors the audit schedule: no local-set run inside the
// window means due, so a down worker catches up instead of skipping a week. The dedupe key
// ai:local:<projectId> is shared with the manual Run, so the two never double-queue.
export const AI_PANEL_WINDOW_HOURS = { weekly: 6 * 24 + 12 };

export async function enqueueAiPanelSchedules({ now = new Date(), log = () => {} } = {}) {
  const out = { enqueued: 0, skipped: 0, due: 0, jobIds: [] };
  const ready = DEFAULT_ENGINE_KEYS.filter((k) => engineStatus()[k]?.ok);
  const projects = await q('SELECT p.id, p.workspace_id, p.settings FROM projects p JOIN workspaces w ON w.id = p.workspace_id ORDER BY p.id');
  for (const p of projects) {
    let settings = p.settings;
    if (typeof settings === 'string') { try { settings = JSON.parse(settings); } catch { settings = {}; } }
    const hours = AI_PANEL_WINDOW_HOURS[settings?.ai_panel_schedule];
    if (!hours) { out.skipped++; continue; }
    if (!ready.length) { out.skipped++; continue; }
    const prompts = await q('SELECT id FROM ai_prompts WHERE project_id = ? AND prompt_set = \'local\' AND active = 1 ORDER BY id', [p.id]);
    if (!prompts.length) { out.skipped++; continue; }
    const lastRow = await one('SELECT MAX(run_at) AS last_run FROM ai_runs WHERE project_id = ? AND prompt_id IN (SELECT id FROM ai_prompts WHERE project_id = ? AND prompt_set = \'local\')', [p.id, p.id]);
    if (lastRow?.last_run && now.getTime() - new Date(lastRow.last_run).getTime() < hours * 3600 * 1000) { out.skipped++; continue; }
    out.due++;
    const id = await enqueue('ai_run', { key: `ai:local:${p.id}`, projectId: p.id, promptIds: prompts.map((r) => r.id), engines: DEFAULT_ENGINE_KEYS, trigger: 'scheduled' }, { workspaceId: p.workspace_id, dedupe: true });
    out.enqueued++;
    out.jobIds.push(id);
  }
  log('info', `enqueueAiPanelSchedules: ${out.enqueued} due panel runs queued, ${out.skipped} projects not due, off, empty or engineless`);
  return out;
}
