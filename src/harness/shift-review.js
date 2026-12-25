// Harness Wave 5 — the shift-review routine (spec §3.5, Hermes addendum B #6): the
// end-of-shift debrief. A scheduled pass over recent work-log entries and working notes
// that distils what the business's AIs actually did into draft SOPs and SOP revisions,
// filed as proposals in the Wave 3 approval queue. Nothing self-written goes live
// unapproved (Appendix A #25) — distillation proposes, the owner signs.
//
// The routine definition mirrors the Flows ROUTINE_CATALOG entry shape (key / kind /
// cadence / flag) and rides the same durable jobs scheduler every other routine rides
// (registerJob + a daily deduped ensure from the worker's scheduleJobs, the Wave 2
// checkpoint pattern). It is not appended to src/flows/routines.js ROUTINE_CATALOG:
// that catalog is the Flows lane's own surface, pinned at 10 entries by its test
// (test/flows-routines.test.js) — the harness lane registers its routine with the
// scheduler directly instead of renumbering another lane's catalog.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { registerJob, enqueue } from '../jobs.js';
import { listEntries } from './worklog.js';
import { listNotes } from './memory.js';
import { listApprovals } from './policy.js';
import { proposeSop, slugify } from './sops.js';

export const SHIFT_REVIEW_ROUTINE = Object.freeze({
  key: 'harness-shift-review',
  name: 'Shift Review — SOP Distillation',
  kind: 'scan',
  cadence: 'daily',
  flag: 'HARNESS_SOPS',
  description: 'Daily: recent AI work-log entries and working notes are distilled into draft SOPs and SOP revisions, filed in the owner approval queue. Nothing goes live unapproved — the routine proposes, the owner signs the binder.',
});

const REPEAT_MIN = 2; // a pattern is work done the same way at least twice (§3.5: "you just did this the same way twice")

// Distil one project: group the window's action entries by tool; a tool used
// repeatedly is a procedure trying to exist. Each pattern becomes ONE draft —
// steps compiled from the recorded summaries, in order — filed as a queue proposal
// unless the same slug is already live-pending (a pending proposal or an existing
// SOP with that slug means the pattern is already spoken for).
export async function previewShiftReview(workspaceId, { projectId, sinceHours = 24 } = {}) {
  const ws = Number(workspaceId);
  const pid = Number(projectId);
  if (!pid) throw Object.assign(new Error('shift review needs a project scope'), { code: 'project_required' });
  const hours = Math.max(1, Number(sinceHours) || 24);
  const since = Date.now() - hours * 3600000;
  const entries = (await listEntries(ws, { projectId: pid, limit: 200 }))
    .filter((e) => new Date(e.created_at).getTime() >= since)
    .filter((e) => ['written', 'spent', 'sent'].includes(e.state));
  const byTool = new Map();
  for (const e of entries) {
    if (!byTool.has(e.tool)) byTool.set(e.tool, []);
    byTool.get(e.tool).push(e);
  }
  const notes = await listNotes(ws, pid).catch(() => []);
  const pending = await listApprovals(ws, { status: 'pending', projectId: pid, limit: 200 }).catch(() => []);
  const pendingSlugs = new Set(pending.filter((a) => a.tool === 'harness/sop-propose')
    .map((a) => String(a.entity_ref || '').replace(/^sop:/, '')));

  const candidates = [];
  let patterns = 0;
  for (const [tool, list] of byTool) {
    if (list.length < REPEAT_MIN) continue;
    patterns += 1;
    const slug = `auto-${slugify(tool)}`;
    const existing = await one("SELECT id FROM brain_documents WHERE workspace_id = ? AND project_id = ? AND collection = 'procedures' AND slug = ? AND status = 'current'", [ws, pid, slug]);
    const steps = [...new Set(list.map((e) => e.summary).filter(Boolean))].slice(0, 12);
    const status = pendingSlugs.has(slug) ? 'pending' : existing ? 'exists' : 'ready';
    candidates.push({ slug, tool, entries: list.length, status, steps });
  }
  return { patterns, candidates, since_hours: hours, entries_seen: entries.length, notes_seen: notes.length, notes };
}

export async function runShiftReview(workspaceId, { projectId, sinceHours = 24, actor = {} } = {}) {
  const ws = Number(workspaceId);
  const pid = Number(projectId);
  const preview = await previewShiftReview(ws, { projectId: pid, sinceHours });
  const proposals = [];
  for (const c of preview.candidates) {
    if (c.status !== 'ready') continue;
    const body = [
      `# How ${c.tool} work gets done here`, '',
      `Distilled by shift review from ${c.entries} recorded ${c.tool} actions in the last ${preview.since_hours}h. These are the steps the business's AIs actually took, written down for the owner's signature:`,
      '', ...c.steps.map((s, i) => `${i + 1}. ${s}`), '',
      ...(preview.notes.length ? ['## Working notes carried into this draft', '', ...preview.notes.map((n) => `- **${n.title}** — ${n.digest || ''}`), ''] : []),
    ].join('\n');
    const approval = await proposeSop(ws, pid, {
      slug: c.slug, title: `How ${c.tool} work gets done here`,
      description: `Distilled by shift review from ${c.entries} ${c.tool} actions in the last ${preview.since_hours}h.`,
      body_md: body, references: [],
    }, { requester: { ...(actor || {}), kind: 'routine', routine: SHIFT_REVIEW_ROUTINE.key }, source: 'shift-review routine' });
    proposals.push({ slug: c.slug, approval_id: approval.id, tool: c.tool, entries: c.entries });
  }
  return { patterns: preview.patterns, proposals, candidates: preview.candidates, entries_seen: preview.entries_seen, notes_seen: preview.notes_seen };
}

// The scheduled handler: one pass per (workspace, project) that has recent work-log
// activity. Every expected path returns done:true (the jobs tick requeues anything
// else forever — the checkpoint poison-loop lesson, Dec 16, 2026).
export async function harnessShiftReviewHandler() {
  if (!config.harness?.sops) return { done: true, result: { skipped: 'flag_off' } };
  const scopes = await q(`SELECT DISTINCT workspace_id, project_id FROM harness_work_log WHERE project_id IS NOT NULL AND created_at >= DATE_SUB(NOW(), INTERVAL 2 DAY)`);
  let filed = 0;
  for (const s of scopes) {
    const out = await runShiftReview(Number(s.workspace_id), { projectId: Number(s.project_id) }).catch(() => null);
    if (out) filed += out.proposals.length;
  }
  return { done: true, result: { scopes: scopes.length, proposals_filed: filed } };
}
registerJob('harness_shift_review', harnessShiftReviewHandler);

// One deduped job per day (the books/recurring + checkpoint pattern: enqueue's dedupe
// only matches queued/running rows, so skip when today's key exists in ANY state).
export async function ensureHarnessShiftReviewJobs() {
  if (!config.harness?.sops) return;
  const day = new Date().toISOString().slice(0, 10);
  const key = `harness_shift_review:${day}`;
  const dedupeKey = crypto.createHash('sha256').update(JSON.stringify(['harness_shift_review', null, key])).digest('hex');
  if (await one('SELECT id FROM jobs WHERE workspace_id IS NULL AND dedupe_key = ? LIMIT 1', [dedupeKey])) return;
  await enqueue('harness_shift_review', { key }, { dedupe: true }).catch(() => {});
}
