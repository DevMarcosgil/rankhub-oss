// Live Campaigns — the real-data counterpart to the Market Campaign game.
// The game (src/learn/market-*) simulates months in ros_learning_records and
// never touches this module. Everything here is read from operating tables:
//   leads      crm_opportunities (a lead reaches a territory only through its
//              linked field job's coordinates — otherwise it is reported as
//              unattributed, never guessed)
//   jobs       field_jobs, placed in a campaign's territory by haversine
//              distance to the strategy_areas centre inside its radius
//   entered    strategy_campaigns rounds_json (owner-entered journal figures,
//              always labelled as entered, never blended with auto-fed counts)
//   books      books_marketing_spend is project-level by channel with NO
//              campaign or area link in the schema, so it is shown whole and
//              labelled unallocated. Separately, a reconciliation partitions
//              that one Books universe by a deterministic channel↔campaign
//              match (channel text vs campaign tactic/market, month inside
//              the campaign's run, each entry to at most one campaign) so
//              campaign-matched + unmatched = the Books total by
//              construction. Entered rounds stay a separate universe and
//              are never blended into it.
//   rivals     competitor_watch + competitor_snapshots (project-level; the
//              snapshots carry no territory, so rivals are never faked per-area)
// Every figure carries its source label. Money is integer cents.
import { q } from '../db.js';
import { toCsv } from '../util/csv.js';
import { campaignBook } from './campaign-store.js';
import { tactics } from './campaign-engine.js';

export const SOURCE = {
  leads: 'CRM opportunities',
  jobs: 'Field jobs',
  entered: 'Journal rounds (entered by owner)',
  books: 'Books marketing spend (whole business, not split by campaign)',
  rivals: 'Competitor watch + monthly snapshots',
};

const COARSE = new Set(['city', 'state', 'zip']);
export function usableCoords(job) {
  const lat = Number(job.lat), lng = Number(job.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  if (Math.abs(lat) > 85 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return false;
  if (job.geocode_precision && COARSE.has(String(job.geocode_precision))) return false;
  return true;
}
export function haversineKm(lat1, lon1, lat2, lon2) {
  const rad = d => d * Math.PI / 180;
  const a = Math.sin(rad(lat2 - lat1) / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
export function inArea(job, area) {
  if (!area || !usableCoords(job)) return false;
  return haversineKm(Number(job.lat), Number(job.lng), Number(area.lat), Number(area.lon)) <= Number(area.radius_km);
}
export function monthRange(started, today, cap = 24) {
  const out = [];
  let [y, m] = started.slice(0, 7).split('-').map(Number);
  const [ty, tm] = today.slice(0, 7).split('-').map(Number);
  while ((y < ty || (y === ty && m <= tm)) && out.length < cap) {
    out.push(y + '-' + String(m).padStart(2, '0'));
    if (++m > 12) { m = 1; y++; }
  }
  return out;
}

const blankMonth = month => ({
  month, leads: 0, leadsUnattributed: 0, leadsOutside: 0,
  received: 0, booked: 0, completed: 0,
  enteredLeads: 0, enteredWon: 0, enteredSpend: 0, enteredRevenue: 0, enteredCosts: 0,
});

export async function liveCampaignBook(s, vertical, today = new Date().toISOString().slice(0, 10)) {
  const args = [s.workspaceId, s.projectId];
  const [book, areas, jobs, opps, booksRows, watch, snaps, reportRow] = await Promise.all([
    campaignBook(s, vertical),
    q('SELECT id,name,lat,lon,radius_km FROM strategy_areas WHERE workspace_id=? AND project_id=?', args),
    q(`SELECT id,lat,lng,geocode_precision,opportunity_id,
         COALESCE(DATE_FORMAT(date_received,'%Y-%m'),DATE_FORMAT(created_at,'%Y-%m')) received,
         DATE_FORMAT(date_contract,'%Y-%m') booked, DATE_FORMAT(date_completed,'%Y-%m') completed
       FROM field_jobs WHERE workspace_id=? AND project_id=? AND archived_at IS NULL`, args),
    q(`SELECT id,DATE_FORMAT(created_at,'%Y-%m') month FROM crm_opportunities
       WHERE workspace_id=? AND project_id=? AND archived_at IS NULL`, args),
    q(`SELECT month,channel,spend_cents FROM books_marketing_spend
       WHERE workspace_id=? AND project_id=? ORDER BY month DESC,channel ASC LIMIT 240`, args),
    q('SELECT domain,DATE_FORMAT(added_at,\'%Y-%m-%d\') added FROM competitor_watch WHERE project_id=? ORDER BY domain', [s.projectId]),
    q(`SELECT domain,month,organic_etv,organic_count,paid_etv,DATE_FORMAT(fetched_at,'%Y-%m-%d') fetched
       FROM competitor_snapshots WHERE project_id=? ORDER BY domain ASC,month DESC`, [s.projectId]),
    q('SELECT MAX(report_month) latest FROM market_reports WHERE workspace_id=? AND project_id=?', args),
  ]);
  const areaById = new Map(areas.map(a => [a.id, a]));
  const jobById = new Map(jobs.map(j => [j.id, j]));
  const jobByOpp = new Map();
  for (const j of jobs) if (j.opportunity_id != null) jobByOpp.set(Number(j.opportunity_id), j);

  const campaigns = book.campaigns.map(c => {
    const area = c.area != null ? areaById.get(c.area) || null : null;
    // Realty campaigns name a market, not a mapped territory, and a services
    // campaign whose area was deleted has nothing honest to attribute to:
    // both fall back to whole-business counts, labelled as such.
    const attribution = area ? 'territory' : 'project';
    const months = monthRange(c.started, today).map(blankMonth);
    const byMonth = new Map(months.map(r => [r.month, r]));
    const unattr = { jobsNoLocation: 0, jobsOutside: 0, leadsUnattributed: 0, leadsOutside: 0 };
    const inside = j => attribution === 'project' || inArea(j, area);
    for (const j of jobs) {
      if (attribution === 'territory' && !usableCoords(j)) { unattr.jobsNoLocation++; continue; }
      if (!inside(j)) { unattr.jobsOutside++; continue; }
      for (const [field, key] of [['received', 'received'], ['booked', 'booked'], ['completed', 'completed']]) {
        const row = j[field] && byMonth.get(j[field]);
        if (row) row[key]++;
      }
    }
    for (const o of opps) {
      const row = byMonth.get(o.month);
      if (!row) continue;
      if (attribution === 'project') { row.leads++; continue; }
      const j = jobByOpp.get(Number(o.id));
      if (!j || !usableCoords(j)) { row.leadsUnattributed++; unattr.leadsUnattributed++; }
      else if (inArea(j, area)) row.leads++;
      else { row.leadsOutside++; unattr.leadsOutside++; }
    }
    for (const r of c.rounds) {
      const row = byMonth.get(String(r.day).slice(0, 7));
      if (!row) continue;
      row.enteredLeads += r.leads; row.enteredWon += r.won;
      row.enteredSpend += r.spent; row.enteredRevenue += r.revenue; row.enteredCosts += r.costs;
    }
    const sum = k => months.reduce((t, r) => t + r[k], 0);
    return {
      ...c, areaName: area?.name || null, attribution,
      months, unattributed: unattr,
      auto: { leads: sum('leads'), received: sum('received'), booked: sum('booked'), completed: sum('completed') },
    };
  });

  const booksByMonth = new Map();
  for (const r of booksRows) {
    if (!booksByMonth.has(r.month)) booksByMonth.set(r.month, { month: r.month, total: 0, channels: [] });
    const g = booksByMonth.get(r.month);
    g.total += Number(r.spend_cents); g.channels.push({ channel: r.channel, spend: Number(r.spend_cents) });
  }
  // Books reconciliation: partition the SAME Books rows the totals above are
  // built from. A row matches a campaign when its month falls inside the
  // campaign's run and its channel text names the campaign's tactic (key or
  // label tokens) or its market. Campaigns are tried in id order (earliest
  // campaign wins) and each row lands in at most one campaign, so matched +
  // unmatched = total by construction. This is a reporting partition of the
  // Books universe only — entered journal spend is a different source and
  // never enters it.
  const normText = v => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const tokenSet = v => new Set(normText(v).split(' ').filter(Boolean));
  const matchers = campaigns.map(c => {
    const label = tactics[vertical]?.[c.plan?.tactic]?.[0] || '';
    return {
      id: c.id, months: new Set(c.months.map(m => m.month)),
      tacticTokens: new Set([...tokenSet(c.plan?.tactic), ...tokenSet(label)]),
      market: normText(c.market),
    };
  }).sort((a, b) => a.id - b.id);
  const matchFor = row => {
    const chNorm = normText(row.channel), chTokens = tokenSet(row.channel);
    for (const m of matchers) {
      if (!m.months.has(row.month)) continue;
      if ([...m.tacticTokens].some(t => chTokens.has(t))) return m.id;
      if (m.market && chNorm && (chNorm.includes(m.market) || m.market.includes(chNorm))) return m.id;
    }
    return null;
  };
  const reconChannels = booksRows.map(r => ({
    month: r.month, channel: r.channel, spend: Number(r.spend_cents), campaignId: matchFor(r),
  }));
  const reconMatched = reconChannels.filter(x => x.campaignId != null).reduce((n, x) => n + x.spend, 0);
  const reconTotal = reconChannels.reduce((n, x) => n + x.spend, 0);
  const booksReconciliation = {
    total: reconTotal, matched: reconMatched, unmatched: reconTotal - reconMatched,
    perCampaign: campaigns.map(c => ({
      id: c.id, market: c.market,
      matched: reconChannels.filter(x => x.campaignId === c.id).reduce((n, x) => n + x.spend, 0),
    })),
    channels: reconChannels,
    source: 'Books marketing spend · channel-matched to campaigns by tactic/market and month; each entry counts once',
  };
  const snapsByDomain = new Map();
  for (const sn of snaps) {
    const key = String(sn.domain).replace(/^www\./, '');
    if (!snapsByDomain.has(key)) snapsByDomain.set(key, []);
    if (snapsByDomain.get(key).length < 2) snapsByDomain.get(key).push(sn);
  }
  const rivals = watch.map(w => {
    const list = snapsByDomain.get(String(w.domain).replace(/^www\./, '')) || [];
    const [latest, prior] = list;
    return {
      domain: w.domain, added: w.added,
      latestMonth: latest?.month || null, lastChange: latest?.fetched || null,
      organicEtv: latest ? Number(latest.organic_etv) : null,
      organicCount: latest?.organic_count ?? null,
      paidEtv: latest ? Number(latest.paid_etv) : null,
      etvChange: latest && prior ? Number(latest.organic_etv) - Number(prior.organic_etv) : null,
    };
  });
  return {
    campaigns, progress: book.progress,
    booksSpend: [...booksByMonth.values()],
    booksReconciliation,
    rivals, latestMarketReport: reportRow?.[0]?.latest || null,
    sources: SOURCE,
  };
}

// Board-report rows in the market-report.js shape (one measure per row, so a
// workbook pivot stays numeric), plus the source of every figure.
export function liveReportRows(book, campaign) {
  const rows = [];
  const add = (section, month, metric, value, unit, source) =>
    rows.push({ section, subject: campaign.market, month, metric, value, unit, source });
  for (const m of campaign.months) {
    add('Activity', m.month, 'Leads in territory', m.leads, 'count', SOURCE.leads);
    if (campaign.attribution === 'territory') {
      add('Activity', m.month, 'Leads not attributable', m.leadsUnattributed, 'count', SOURCE.leads);
      add('Activity', m.month, 'Leads outside territory', m.leadsOutside, 'count', SOURCE.leads);
    }
    add('Activity', m.month, 'Jobs received', m.received, 'count', SOURCE.jobs);
    add('Activity', m.month, 'Jobs booked (contract date)', m.booked, 'count', SOURCE.jobs);
    add('Activity', m.month, 'Jobs completed', m.completed, 'count', SOURCE.jobs);
    add('Journal', m.month, 'Entered leads', m.enteredLeads, 'count', SOURCE.entered);
    add('Journal', m.month, 'Entered customers won', m.enteredWon, 'count', SOURCE.entered);
    add('Journal', m.month, 'Entered spend', m.enteredSpend / 100, 'USD', SOURCE.entered);
    add('Journal', m.month, 'Entered receipts', m.enteredRevenue / 100, 'USD', SOURCE.entered);
    add('Journal', m.month, 'Entered variable costs', m.enteredCosts / 100, 'USD', SOURCE.entered);
  }
  for (const b of book.booksSpend) {
    add('Spend', b.month, 'Books marketing spend (whole business)', b.total / 100, 'USD', SOURCE.books);
    for (const ch of b.channels) add('Spend', b.month, 'Books channel: ' + ch.channel, ch.spend / 100, 'USD', SOURCE.books);
  }
  if (book.booksReconciliation) {
    const rc = book.booksReconciliation;
    add('Reconciliation', '', 'Books spend total', rc.total / 100, 'USD', rc.source);
    add('Reconciliation', '', 'Books spend campaign-matched', rc.matched / 100, 'USD', rc.source);
    add('Reconciliation', '', 'Books spend unmatched', rc.unmatched / 100, 'USD', rc.source);
  }
  for (const r of book.rivals) {
    if (!r.latestMonth) continue;
    add('Rivals', r.latestMonth, r.domain + ' organic value estimate', r.organicEtv, 'USD', SOURCE.rivals);
    add('Rivals', r.latestMonth, r.domain + ' organic keywords', r.organicCount, 'count', SOURCE.rivals);
    add('Rivals', r.latestMonth, r.domain + ' paid value estimate', r.paidEtv, 'USD', SOURCE.rivals);
  }
  return rows;
}
export function liveCampaignCsv(book, campaign) {
  const cols = ['Section', 'Subject', 'Month', 'Metric', 'Value', 'Unit', 'Source']
    .map(label => ({ label, key: label.toLowerCase() }));
  return toCsv(cols, liveReportRows(book, campaign));
}
