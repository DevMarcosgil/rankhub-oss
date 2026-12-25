// src/simple/score-alert.js — the spec's "weekly Local Rank Score" push (iOS spec §4). Mondays from 09:00 Eastern, once
// per Simple project per ISO week, to the workspace owners/admins, as a 'rank_score' notification (so the bell and both
// push channels apply). The kind is OFF by default (src/crm/comm-rules.js): notify() writes a row only for a person who
// ticked it. A project whose score is unknown gets nothing: no invented numbers.
import { q, one } from '../db.js';
import { loadRankRows, localRankScore } from './score.js';
import { notify, managers } from '../crm/notifications.js';

const realSource = async (projectId, { asOf, weeksBack = 0 }) => localRankScore(await loadRankRows(projectId, { asOf, weeksBack }));
let source = realSource;
export function setScoreSource(fn) { source = fn || realSource; }
// Called by scheduleJobs every minute: once a week is fully done in this process, later Monday ticks cost nothing.
let doneWeek = null;
export function resetScoreAlertGuard() { doneWeek = null; }

export function isoWeek(date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}
export function easternClock(date) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', hourCycle: 'h23' }).formatToParts(date).map((p) => [p.type, p.value]));
  return { weekday: parts.weekday, hour: Number(parts.hour) };
}

export async function weeklyScoreAlerts({ now = new Date() } = {}) {
  const { weekday, hour } = easternClock(now);
  const week = isoWeek(now);
  const out = { week, notified: 0, skipped: 0 };
  if (weekday !== 'Mon' || hour < 9 || doneWeek === week) return out;
  const projects = await q('SELECT p.id, p.workspace_id FROM projects p JOIN simple_profiles s ON s.project_id = p.id ORDER BY p.id LIMIT 2000').catch(() => []);
  for (const p of projects) {
    const url = `/seo/dashboard?project=${p.id}&week=${week}`;
    if (await one("SELECT id FROM crm_notifications WHERE workspace_id = ? AND kind = 'rank_score' AND url = ? LIMIT 1", [p.workspace_id, url])) { out.skipped++; continue; }
    const ids = await managers(p.workspace_id);
    // Nobody opted in to this kind: skip the rank queries. (notify() would write nothing for them anyway.)
    const optedIn = ids.length ? await one(`SELECT user_id FROM crm_notification_prefs WHERE workspace_id = ? AND kind = 'rank_score' AND in_app = 1 AND user_id IN (${ids.map(() => '?').join(',')}) LIMIT 1`, [p.workspace_id, ...ids]) : null;
    if (!optedIn) { out.skipped++; continue; }
    const s = await source(p.id, { asOf: now, weeksBack: 0 });
    if (s?.score == null) { out.skipped++; continue; }
    const prev = await source(p.id, { asOf: now, weeksBack: 1 });
    const delta = prev?.score == null ? '' : s.score > prev.score ? ` (up ${s.score - prev.score})` : s.score < prev.score ? ` (down ${prev.score - s.score})` : ' (no change)';
    const r = await notify({ workspaceId: p.workspace_id, projectId: p.id }, ids, { kind: 'rank_score', title: `Local Rank Score ${s.score}${delta}`, body: `${s.top3} of ${s.checked} checked searches are in the top 3.`, url });
    out.notified += r.notified ? 1 : 0;
  }
  doneWeek = week; // the per-URL dedupe above still protects a restart or a second process
  return out;
}
