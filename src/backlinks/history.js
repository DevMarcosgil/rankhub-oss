// Backlink history and the lost-link timeline (spec row 15). Pure functions over DataForSEO backlinks/history/live items,
// which are monthly snapshots from 2019-01 with new_/lost_ counts from 2021-05 (field names from the doc mirror,
// v3__backlinks__history__live). Nothing here estimates: a month the provider did not give a count for stays null.

const MS_DAY = 86400000;
const num = (v) => (v == null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
const monthOf = (d) => new Date(d).toISOString().slice(0, 7);

// A month is flagged as a link-loss month when it lost at least this share of the links the month before held,
// and at least this many links (so a 3-link site losing 1 is not an alarm). Documented in the page's "computed" note.
export const LOSS_SHARE = 0.2;
export const LOSS_MIN_LINKS = 10;

export function historyRows(items, { sinceMonth = null } = {}) {
  const sorted = (items || []).filter((x) => x && x.date).slice().sort((a, b) => new Date(a.date) - new Date(b.date));
  const out = [];
  let prev = null;
  for (const it of sorted) {
    const backlinks = num(it.backlinks);
    const lost = num(it.lost_backlinks);
    const created = num(it.new_backlinks);
    const lostDomains = num(it.lost_referring_domains);
    const prevBacklinks = prev ? num(prev.backlinks) : null;
    const lostShare = lost != null && prevBacklinks ? Math.round((lost / prevBacklinks) * 1000) / 10 : null;
    out.push({
      month: monthOf(it.date),
      date: new Date(it.date).toISOString().slice(0, 10),
      rank: num(it.rank),
      backlinks,
      referringDomains: num(it.referring_domains),
      nofollowDomains: num(it.referring_domains_nofollow),
      broken: num(it.broken_backlinks),
      newBacklinks: created,
      lostBacklinks: lost,
      netBacklinks: created != null && lost != null ? created - lost : (backlinks != null && prevBacklinks != null ? backlinks - prevBacklinks : null),
      newDomains: num(it.new_referring_domains),
      lostDomains,
      lostShare,
      bigLoss: lost != null && lost >= LOSS_MIN_LINKS && prevBacklinks ? lost / prevBacklinks >= LOSS_SHARE : false,
    });
    prev = it;
  }
  return sinceMonth ? out.filter((r) => r.month >= sinceMonth) : out;
}

// KPI facts over the rows shown. Every figure is a count taken straight from the rows; nothing is projected.
export function historySummary(rows) {
  const have = rows.filter((r) => r.backlinks != null);
  if (!have.length) return null;
  const last = have[have.length - 1];
  const peak = have.reduce((a, r) => (r.backlinks > a.backlinks ? r : a), have[0]);
  const yearAgo = have.find((r) => r.month === monthOf(new Date(new Date(last.date).getTime() - 365 * MS_DAY)))
    || null;
  const withLost = rows.filter((r) => r.lostBacklinks != null);
  const worst = withLost.reduce((a, r) => (!a || r.lostBacklinks > a.lostBacklinks ? r : a), null);
  const lostLast12 = withLost.slice(-12).reduce((n, r) => n + r.lostBacklinks, 0);
  const lostDomainsLast12 = rows.filter((r) => r.lostDomains != null).slice(-12).reduce((n, r) => n + r.lostDomains, 0);
  return {
    current: last,
    peak,
    yearAgo,
    change12: yearAgo && yearAgo.backlinks != null ? last.backlinks - yearAgo.backlinks : null,
    worstLossMonth: worst && worst.lostBacklinks > 0 ? worst : null,
    lostLast12: withLost.length ? lostLast12 : null,
    lostDomainsLast12: rows.some((r) => r.lostDomains != null) ? lostDomainsLast12 : null,
    bigLossMonths: rows.filter((r) => r.bigLoss).map((r) => r.month),
    firstMonth: rows[0].month,
    lastMonth: last.month,
  };
}

// The inclusive start month for the ?range= chips (1m|6m|1y|2y|all); null = everything the provider returned.
export function sinceFor(range, now = new Date()) {
  const months = { '1m': 1, '6m': 6, '1y': 12, '2y': 24 }[range];
  if (!months) return null;
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - months, 1));
  return d.toISOString().slice(0, 7);
}
