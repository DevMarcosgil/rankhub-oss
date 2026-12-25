// src/simple/home.js — the view model for the SEO Simple home. Spec 2026-10-04-simple-mode §5.
// Reads stored rows only (rank_runs, map_rank_runs, ...): opening the home never spends.
import { loadRankRows, localRankScore, rivalScore, whoIsFirst, bestPosition } from './score.js';
import { locationName } from '../data/locations.js';
import { monthSpend, planFor } from '../plans.js';
import { loadCompare } from './compare.js';
import { buildCards } from './actions.js';
import { q, one } from '../db.js';
import { latestSnapshot } from '../tools/local.js';
import { loadPack } from '../harvest/rules.js';

function trend(nowPos, oldPos) {
  if (nowPos == null && oldPos == null) return null;
  if (oldPos == null) return 'up';
  if (nowPos == null) return 'down';
  return nowPos < oldPos ? 'up' : nowPos > oldPos ? 'down' : 'same';
}
// Closest to a win first: 4-10, then 11-20, then top 3, then not ranked.
function bucket(b) { return b == null ? 3 : b <= 3 ? 2 : b <= 10 ? 0 : 1; }

const parse = (v, d) => { if (v == null) return d; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return d; } };
// Audits stored before checkKey existed: map the Paige rule id to its CHECKS key through the rule pack.
let RULE_CHECK = null;
function checkKeyFor(c) {
  if (c.checkKey) return c.checkKey;
  if (!RULE_CHECK) { try { RULE_CHECK = new Map(loadPack('paige-gbp-60').rules.map((r) => [r.id, r.automatable?.check])); } catch { RULE_CHECK = new Map(); } }
  return RULE_CHECK.get(c.id) || null;
}

// Inputs for the action cards (src/simple/actions.js), from stored rows only.
async function cardInputs(project, profile, rows, compare) {
  const crawl = await one('SELECT id FROM crawls WHERE project_id = ? AND state = "done" ORDER BY id DESC LIMIT 1', [project.id]);
  const crawlIssues = crawl ? await q('SELECT rule_id, COUNT(*) affected, MIN(url) source_url FROM crawl_issues WHERE crawl_id = ? GROUP BY rule_id', [crawl.id]) : [];
  const ourPages = crawl ? await q('SELECT url, title, h1 FROM crawl_pages WHERE crawl_id = ? AND status = 200', [crawl.id]) : [];
  const snap = await latestSnapshot(project.id);
  const cid = snap?.data?.profile?.cid || parse(project.settings, {})?.cid || null;
  const audit = cid ? await one('SELECT result FROM gbp_audits WHERE cid = ? AND workspace_id = ? AND state = "done" ORDER BY id DESC LIMIT 1', [String(cid), project.workspace_id]) : null;
  const gbpFailing = audit ? (parse(audit.result, {}).failing || []).map((c) => ({ check: checkKeyFor(c), points: Number(c.points), earned: Number(c.earned) })).filter((c) => c.check) : [];
  const state = await q('SELECT source_url, status, observed_at FROM customer_actions WHERE workspace_id = ? AND project_id = ? AND source_url LIKE "simple:%"', [project.workspace_id, project.id]);
  const keyOf = (s) => String(s.source_url).slice('simple:'.length);
  return {
    gbpFailing, rankRows: rows, ourPages, crawlIssues: crawlIssues.map((i) => ({ rule_id: i.rule_id, affected: Number(i.affected), source_url: i.source_url })),
    ourReviews: compare.ourReviews ?? null, rivalReviews: compare.rivalReviews || [], localLinks: compare.localLinks || { ours: [], theirs: [] },
    done: state.filter((s) => s.status === 'done').map(keyOf),
    skipped: state.filter((s) => s.status === 'skipped' && s.observed_at).map((s) => ({ key: keyOf(s), skipped_at: new Date(s.observed_at).toISOString() })),
    taken: new Set(state.filter((s) => s.status === 'open' || s.status === 'in_progress').map(keyOf)),
    services: profile.services || [], towns: profile.towns || [],
  };
}

// Did it work: 12 weekly score points, the Done marks of the same window, and this week's movers.
async function history(project, rows, now) {
  const weeks = [];
  for (let w = 11; w >= 0; w--) {
    const r = w === 0 ? rows : await loadRankRows(project.id, { asOf: now, weeksBack: w });
    weeks.push({ week_start: new Date(now.getTime() - w * 7 * 86400000).toISOString().slice(0, 10), score: localRankScore(r).score });
  }
  // Ruling (ledger): the done timestamp is customer_actions.observed_at, set on every take / done / skip.
  const marks = await q('SELECT title, observed_at FROM customer_actions WHERE workspace_id = ? AND project_id = ? AND source_url LIKE "simple:%" AND status = "done" AND observed_at >= ? ORDER BY observed_at', [project.workspace_id, project.id, new Date(now.getTime() - 84 * 86400000)]);
  const prev = new Map((await loadRankRows(project.id, { asOf: now, weeksBack: 1 })).map((r) => [r.keyword_id, bestPosition(r)]));
  const movers = { up: [], down: [] };
  for (const r of rows) {
    const a = prev.get(r.keyword_id); const b = bestPosition(r);
    if (a == null || b == null || a === b) continue;
    (b < a ? movers.up : movers.down).push({ keyword: r.keyword, from: a, to: b });
  }
  return { weeks, doneMarks: marks.map((m) => ({ week_start: new Date(m.observed_at).toISOString().slice(0, 10), title: m.title })), movers };
}

export async function loadHome(project, workspace, profile, { now = new Date(), rival = null, scoreOnly = false } = {}) {
  const rows = await loadRankRows(project.id, { asOf: now });
  const old = await loadRankRows(project.id, { asOf: now, weeksBack: 4 });
  const oldBy = new Map(old.map((r) => [r.keyword_id, r]));
  const s = localRankScore(rows);
  const s4 = localRankScore(old);
  // A keyword is checked once it has an organic run or a map grid (spec §3.1: score = top-3 / core keywords with a
  // check, so a check that found no top-20 position counts in the denominator; 2026-10-05 review fix). While no
  // checked keyword has any position yet, the block shows its own sentence instead of a 0.
  const ran = s.checked;
  const positioned = rows.filter((r) => bestPosition(r) != null).length;
  const pending = ran === 0;
  const noPosition = !pending && positioned === 0;
  // Plan cap reached before the first check: say when checks resume instead of "running" (spec §8). No dollar figure.
  const capped = pending && (await monthSpend(workspace.id)) >= planFor(workspace).dataUsdPerMonth;
  const rank = rows.map((r) => {
    const b = bestPosition(r);
    const o = oldBy.get(r.keyword_id);
    return {
      keyword: r.keyword, town: locationName(r.location_code), map: r.map, organic: r.organic, best: b, mapChecked: !!r.map_checked, organicChecked: !!r.run_date,
      first: whoIsFirst(r, project.domain), trend: trend(b, o ? bestPosition(o) : null),
      href: `/seo/position-tracking?project=${project.id}&location=${r.location_code}&device=mobile`,
    };
  }).sort((a, b) => bucket(a.best) - bucket(b.best) || (a.best ?? 99) - (b.best ?? 99));
  const ours = String(project.domain || '').toLowerCase().replace(/^www\./, '');
  const rivals = (profile.rivals || [])
    .filter((d) => String(d).toLowerCase().replace(/^www\./, '') !== ours) // our own domain is never a rival (review focus 4)
    .map((d) => ({ domain: d, score: rivalScore(rows, d) }))
    .sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
  const score = { now: s.score, fourWeeksAgo: s4.score, delta: s.score != null && s4.score != null ? s.score - s4.score : null, top3: s.top3, checked: s.checked, total: s.total, ran, unranked: ran - positioned, unchecked: s.total - ran, pending, noPosition, capped };
  if (scoreOnly) return { profile, score, rank, rivals, rows }; // the 60 s poll needs the score block only
  const compare = await loadCompare(project, profile, rival);
  const inputs = await cardInputs(project, profile, rows, compare);
  const cards = buildCards(inputs, { now: now.getTime() }).map((c) => ({ ...c, taken: inputs.taken.has(c.key) }));
  return {
    profile, compare, cards, history: await history(project, rows, now),
    score, rank, rivals, rows,
  };
}
