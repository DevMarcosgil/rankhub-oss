// GoHighLevel parity lane C (2026-11-13), GHL-751: the search keyword behind a call. The website snippet (dni.js, W9.3) already writes
// down each visit that was shown a pool number, with the keyword and source the page passed in (utm_term or kw, utm_source). Here an
// inbound call to a pool number is matched to the latest visit that was shown that same number in the MATCH_MINUTES before the call.
// When more than one visitor was shown the number in that window the match is a best guess, and the report says so ("shared").
// Read only, computed when the report is read (nothing is stored). Flag: CRM_CALL_VISIT_KEYWORD, default off. Every query is scoped by
// workspace and project. Nothing here calls a carrier or sends anything.
import { config } from '../../config.js';
import { q } from '../../db.js';
import { RETENTION_DAYS } from './dni.js';

export const MATCH_MINUTES = 30; // RankHub's own matching window, shown on the page; not a carrier or Google figure
export const visitKeywordOn = () => config.crm?.callVisitKeyword === true;
export const NO_KEYWORD = '(no keyword)';

// One call's match, from the matched visit row (or none) and the number of distinct visitors shown the number in the window. Pure.
export function describeMatch(visit, visitors) {
  if (!visit) return null;
  const n = Number(visitors) || 1;
  return { keyword: String(visit.keyword || '') || NO_KEYWORD, source: String(visit.source || ''), page: String(visit.page || ''), visitors: n, shared: n > 1 };
}
// Calls per keyword, most first; shared counts the calls whose match was a best guess. Pure.
export function keywordTable(matches) {
  const by = new Map();
  for (const m of matches) {
    if (!m) continue;
    const g = by.get(m.keyword) || { keyword: m.keyword, calls: 0, shared: 0 };
    g.calls += 1; if (m.shared) g.shared += 1;
    by.set(m.keyword, g);
  }
  return [...by.values()].sort((a, b) => b.calls - a.calls || a.keyword.localeCompare(b.keyword));
}

// Every inbound call to a pool number in the range (calls to other numbers and calls rejected as spam can never match, so they are not
// counted), with its matched visit. Returns { byCall: { [callId]: match }, keywords, inbound, matched }.
export async function visitReport(scope, days) {
  const win = `v.workspace_id=s.workspace_id AND v.project_id=s.project_id AND v.number_id=s.number_id AND v.created_at <= s.started_at AND v.created_at >= DATE_SUB(s.started_at, INTERVAL ${MATCH_MINUTES} MINUTE)`;
  const calls = await q(`SELECT s.id,
      (SELECT v.id FROM crm_number_visits v WHERE ${win} ORDER BY v.created_at DESC, v.id DESC LIMIT 1) AS visit_id,
      (SELECT COUNT(DISTINCT v.visitor_hash) FROM crm_number_visits v WHERE ${win}) AS visitors
    FROM crm_call_sessions s JOIN crm_phone_numbers pn ON pn.id=s.number_id AND pn.workspace_id=s.workspace_id AND pn.project_id=s.project_id AND pn.pool_id IS NOT NULL
    WHERE s.workspace_id=? AND s.project_id=? AND s.direction='inbound' AND s.status<>'rejected_spam'
      AND s.started_at >= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ? DAY)`, [scope.workspaceId, scope.projectId, Number(days) || 30]);
  const ids = [...new Set(calls.map((c) => Number(c.visit_id)).filter(Boolean))];
  const visits = new Map();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const rows = await q(`SELECT id, keyword, source, page FROM crm_number_visits WHERE workspace_id=? AND project_id=? AND id IN (${chunk.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...chunk]);
    for (const r of rows) visits.set(Number(r.id), r);
  }
  const byCall = {};
  const matches = [];
  for (const c of calls) {
    const m = describeMatch(visits.get(Number(c.visit_id)), c.visitors);
    if (m) { byCall[Number(c.id)] = m; matches.push(m); }
  }
  return { minutes: MATCH_MINUTES, retention_days: RETENTION_DAYS, inbound: calls.length, matched: matches.length, keywords: keywordTable(matches), byCall };
}
