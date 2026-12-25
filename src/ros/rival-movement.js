// Rival movement — diffs the two most recent monthly competitor_snapshots
// for a project and flags the changes an owner would want to know about.
//
// GAP (snapshot schema): competitor_snapshots (migration 004) carries NO
// rank/position column — only organic_etv, organic_count and paid_etv per
// domain per month. Rank here is therefore DERIVED, never stored or faked:
// a domain's rank for a month is its position when that month's snapshot
// domains (the business itself plus every snapshotted rival) are ordered by
// organic_etv descending (domain name breaks ties). That is the same leader
// notion the stored-market summary in src/tools/traffic.js uses.
// Alerts are rendered in-app from this diff only; no email/push sender is
// built here, and no alert rows are written on a read.
import { q, one } from '../db.js';

export const RIVAL_MOVEMENT_ROOT = '/ros/grow/rival-movement';

// Named alert thresholds — a rival must clear BOTH ETV bars (absolute and
// percentage) to count as a surge, so a tiny domain doubling from $10 to $20
// never alerts, and a giant inching up 1% never alerts either.
export const THRESHOLDS = Object.freeze({
  etvGainAbs: 250,
  etvGainPct: 20,
  rankGainPositions: 2,
});

export const SOURCE = 'Competitor watch + monthly snapshots (DataForSEO Labs estimates)';

const norm = d => String(d || '').trim().toLowerCase().replace(/^www\./, '');
const num = v => (v == null || v === '' ? null : Number(v));
const round1 = n => Math.round(n * 10) / 10;

function ranksFor(rows) {
  const sorted = rows
    .filter(r => r.organic_etv != null)
    .sort((a, b) => Number(b.organic_etv) - Number(a.organic_etv) || a.domain.localeCompare(b.domain));
  return new Map(sorted.map((r, i) => [r.domain, i + 1]));
}

// Pure diff. snapshots: rows of {domain, month, organic_etv, organic_count,
// paid_etv} for ONE project (own domain included when snapshotted).
// watch: array of watched rival domains. Returns the two most recent
// snapshot months, one movement row per watched rival, and the alerts.
export function diffSnapshots({ watch = [], snapshots = [], ownDomain = null } = {}) {
  const own = norm(ownDomain) || null;
  const rows = snapshots.map(r => ({
    domain: norm(r.domain), month: String(r.month || ''),
    organic_etv: num(r.organic_etv), organic_count: num(r.organic_count), paid_etv: num(r.paid_etv),
  })).filter(r => r.domain && r.month);
  const months = [...new Set(rows.map(r => r.month))].sort();
  const latestMonth = months[months.length - 1] || null;
  const priorMonth = months[months.length - 2] || null;
  const at = m => new Map(rows.filter(r => r.month === m).map(r => [r.domain, r]));
  const latest = latestMonth ? at(latestMonth) : new Map();
  const prior = priorMonth ? at(priorMonth) : new Map();
  const rankLatest = ranksFor([...latest.values()]);
  const rankPrior = ranksFor([...prior.values()]);

  const watched = [...new Set(watch.map(norm).filter(Boolean))].sort();
  const rivals = watched.map(domain => {
    const cur = latest.get(domain) || null;
    const prev = prior.get(domain) || null;
    const etvDelta = cur && prev && cur.organic_etv != null && prev.organic_etv != null
      ? round1(cur.organic_etv - prev.organic_etv) : null;
    return {
      domain,
      latestMonth: cur ? latestMonth : null,
      priorMonth: prev ? priorMonth : null,
      organicEtv: cur?.organic_etv ?? null,
      priorEtv: prev?.organic_etv ?? null,
      etvDelta,
      etvDeltaPct: etvDelta != null && prev.organic_etv > 0 ? round1((etvDelta / prev.organic_etv) * 100) : null,
      organicCount: cur?.organic_count ?? null,
      countDelta: cur && prev && cur.organic_count != null && prev.organic_count != null
        ? cur.organic_count - prev.organic_count : null,
      paidEtv: cur?.paid_etv ?? null,
      rankLatest: rankLatest.get(domain) ?? null,
      rankPrior: rankPrior.get(domain) ?? null,
      // Positive rankDelta = positions gained (rank number went down).
      rankDelta: rankLatest.has(domain) && rankPrior.has(domain) ? rankPrior.get(domain) - rankLatest.get(domain) : null,
      isNew: !!cur && !prev && !!priorMonth,
      disappeared: !cur && !!prev,
    };
  });

  const alerts = [];
  if (latestMonth && priorMonth) {
    const leaderNow = [...rankLatest.entries()].find(([, r]) => r === 1)?.[0] || null;
    const leaderBefore = [...rankPrior.entries()].find(([, r]) => r === 1)?.[0] || null;
    if (leaderBefore && leaderNow && leaderBefore !== leaderNow) {
      alerts.push({ kind: 'lost_first', domain: leaderBefore, isOwn: leaderBefore === own,
        message: (leaderBefore === own ? 'Your business' : leaderBefore) + ' lost the #1 spot to ' + leaderNow + '.' });
      alerts.push({ kind: 'took_first', domain: leaderNow, isOwn: leaderNow === own,
        message: (leaderNow === own ? 'Your business' : leaderNow) + ' took the #1 spot from ' + leaderBefore + '.' });
    }
    for (const r of rivals) {
      if (r.isNew) alerts.push({ kind: 'new_rival', domain: r.domain, isOwn: false,
        message: r.domain + ' appeared in the latest snapshot (' + latestMonth + ') with no prior-month snapshot.' });
      if (r.disappeared) alerts.push({ kind: 'disappeared', domain: r.domain, isOwn: false,
        message: r.domain + ' had a ' + priorMonth + ' snapshot but none in ' + latestMonth + '.' });
      if (r.etvDelta != null && r.etvDelta >= THRESHOLDS.etvGainAbs && r.etvDeltaPct != null && r.etvDeltaPct >= THRESHOLDS.etvGainPct) {
        alerts.push({ kind: 'etv_surge', domain: r.domain, isOwn: false,
          message: r.domain + ' organic value estimate rose $' + r.etvDelta + ' (' + r.etvDeltaPct + '%) month over month.' });
      }
      if (r.rankDelta != null && r.rankDelta >= THRESHOLDS.rankGainPositions) {
        alerts.push({ kind: 'rank_surge', domain: r.domain, isOwn: false,
          message: r.domain + ' gained ' + r.rankDelta + ' positions (now #' + r.rankLatest + ' by organic value).' });
      }
    }
  }
  const order = { lost_first: 0, took_first: 1, etv_surge: 2, rank_surge: 3, new_rival: 4, disappeared: 5 };
  alerts.sort((a, b) => (order[a.kind] - order[b.kind]) || a.domain.localeCompare(b.domain));
  return { latestMonth, priorMonth, ownDomain: own, rivals, alerts, source: SOURCE, thresholds: THRESHOLDS };
}

// Workspace+project scoped read. Returns null when the project is not in the
// workspace (the route answers 404, the same shut-out as sibling Grow tools).
export async function rivalMovementBook(scope) {
  const project = await one('SELECT id,domain FROM projects WHERE workspace_id=? AND id=?', [scope.workspaceId, scope.projectId]);
  if (!project) return null;
  const [watch, snapshots] = await Promise.all([
    q('SELECT domain FROM competitor_watch WHERE project_id=? ORDER BY domain', [scope.projectId]),
    q(`SELECT domain,month,organic_etv,organic_count,paid_etv FROM competitor_snapshots
       WHERE project_id=? ORDER BY month ASC,domain ASC`, [scope.projectId]),
  ]);
  return diffSnapshots({ watch: watch.map(w => w.domain), snapshots, ownDomain: project.domain });
}
