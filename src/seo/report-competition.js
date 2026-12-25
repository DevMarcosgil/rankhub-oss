// Use the same position and map calculations as the monitoring tools.
// Inputs already belong to one workspace and project. No API calls here.
import { competitors, normalizeDomain, unresolvedGoto } from '../engines/ranktrack.js';
import { shareOfVoice, runSignature } from '../engines/local-compare.js';
import { locationByCode } from '../data/locations.js';

const decode = value => {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return null; }
};
const host = value => {
  const domain = normalizeDomain(value);
  return /^(?:[a-z0-9][a-z0-9-]{0,62}\.)+[a-z0-9-]{2,63}$/.test(domain) ? domain : null;
};
const day = value => value ? new Date(value).toISOString().slice(0, 10) : null;
const change = (now, previous) => now == null || previous == null ? null : Math.round((now - previous) * 100) / 100;
const places = value => Number.isInteger(value) && value > 0;
const nearby = row => row.position >= 4 && row.position <= 20;

function observation(row) {
  const list = decode(row.top10);
  const top10 = (Array.isArray(list) ? list : [])
    .filter(t => places(t?.rank) && t.rank <= 10 && !unresolvedGoto(t))
    .map(t => ({ domain:host(t.domain), rank:t.rank })).filter(t => t.domain)
    .sort((a, b) => a.rank - b.rank).slice(0,10);
  const position = places(row.position) ? row.position : null;
  const previous = places(row.previous) ? row.previous : null;
  return {
    keyword:row.keyword, device:row.device, location_code:row.location_code,
    location:row.loc_name || locationByCode(row.location_code)?.name || 'Location ' + row.location_code,
    volume:row.volume, observed_on:day(row.run_date), previous_on:day(row.previous_on),
    position, previous, change:change(previous, position), top10,
  };
}

function priority(a,b) {
  return Number(nearby(b)) - Number(nearby(a)) ||
    Number(!!b.observed_on) - Number(!!a.observed_on) ||
    (b.volume || 0) - (a.volume || 0) || (a.position || Infinity) - (b.position || Infinity);
}

function timeline(series) {
  const months = new Map(series.map(row => [row.month, row]));
  return series.slice(0, 6).map(row => {
    const prev = new Date(row.month + '-01T00:00:00Z');
    prev.setUTCMonth(prev.getUTCMonth() - 1);
    const prior_month = prev.toISOString().slice(0, 7);
    const prevRow = months.get(prior_month);
    const etv_change = change(row.organic_etv, prevRow?.organic_etv);
    return {
      ...row, prior_month, etv_change, count_change:change(row.organic_count, prevRow?.organic_count),
      etv_change_pct:etv_change != null && prevRow.organic_etv > 0 ? Math.round(1000 * etv_change / prevRow.organic_etv) / 10 : null,
    };
  });
}

const inTop10 = row => row.position != null && row.position <= 10;
const noTrend = {month:null,organic_etv:null,organic_count:null,etv_change:null,etv_change_pct:null,count_change:null,fetched_at:null};

function territorySummary(location, group, own) {
  const measured = group.filter(row => row.observed_on);
  const leaders = competitors(measured, own).slice(0, 3).map(c => ({
    domain:c.domain, ours:c.ours, top10_count:c.keywords, avg_position:c.avgPosition, score:c.score,
  }));
  const gaps = [];
  for (const {keyword,top10,position,device,observed_on} of measured) {
    const ahead = top10.find(t => t.domain !== own && (position == null || t.rank < position));
    if (ahead) gaps.push({ keyword, device, observed_on, position, leader:ahead.domain, leader_rank:ahead.rank });
    if (gaps.length === 3) break;
  }
  return { location, measured:measured.length, tracked:group.length, top10:measured.filter(inTop10).length, leaders, gaps };
}

export function buildCompetition({project, rows, history, discoveries = []}) {
  const own = host(project.domain);
  const ranked = rows.map(observation).sort(priority);
  const measured = ranked.filter(row => row.observed_on);
  const overlaps = competitors(measured, own).filter(c => !c.ours);
  const domains = new Map(overlaps.map(c => [c.domain, c]));
  const watched = new Map();
  for (const row of history) {
    const domain = host(row.domain);
    if (!domain || domain === own) continue;
    if (!watched.has(domain)) watched.set(domain, []);
    if (/^\d{4}-(?:0[1-9]|1[0-2])$/.test(row.month)) watched.get(domain).push({
      month:row.month, organic_etv:row.organic_etv == null ? null : Number(row.organic_etv),
      organic_count:row.organic_count, fetched_at:row.fetched_at?.toISOString() || null,
    });
  }
  const additions = new Map();
  for (const row of discoveries) {
    const domain = host(row.domain);
    if (!watched.has(domain)) continue;
    if (!additions.has(domain)) additions.set(domain, []);
    if (additions.get(domain).length < 6) additions.get(domain).push({month:row.month, new_pages:row.new_pages});
  }
  const locations = new Map();
  const examples = new Map();
  for (const row of ranked) {
    if (!locations.has(row.location)) locations.set(row.location, []);
    locations.get(row.location).push(row);
    const seen = new Set();
    for (const {domain,rank} of row.top10) {
      if (seen.has(domain) || domain === own) continue;
      seen.add(domain);
      if (!examples.has(domain)) examples.set(domain, []);
      const records = examples.get(domain);
      if (records.length < 3) records.push({
        keyword:row.keyword, location:row.location, device:row.device, rank, ours:row.position, observed_on:row.observed_on,
      });
    }
  }
  // Keep a bounded response even when the tracked portfolio spans many markets.
  const names = new Set([...domains.keys(), ...watched.keys()]);
  const watchNames = [...names].filter(domain => watched.has(domain)).slice(0, 25);
  const featured = new Set([...watchNames,...domains.keys()].slice(0, 25));
  const rivalRows = [...names].filter(domain => featured.has(domain)).map(domain => {
    const c = domains.get(domain);
    const trend = timeline(watched.get(domain) || []);
    const territories = examples.get(domain) || [];
    return {
      domain, watched:watched.has(domain), discoveries:additions.get(domain) || [],
      top10_count:c?.keywords ?? (measured.some(row => row.top10.length) ? 0 : null),
      avg_position:c?.avgPosition ?? null, score:c?.score ?? null, territories,
      example_keyword:territories[0]?.keyword ?? null, ...(trend[0] || noTrend), trend,
    };
  });
  return {
    competitors:rivalRows, competitor_total:names.size,
    territories:[...locations].slice(0, 12).map(([name, group]) => territorySummary(name, group, own)),
    territory_total:locations.size,
    keywords:{
      total:ranked.length, measured:measured.length, top10:measured.filter(inTop10).length,
      opportunities:measured.filter(nearby).length, with_results:measured.filter(row => row.top10.length).length,
      improved:measured.filter(row => row.change > 0).length, declined:measured.filter(row => row.change < 0).length,
      items:ranked.slice(0, 20).map(({top10, ...fields}) => fields),
    },
  };
}

export function mapEvidence(rows, project) {
  const maps = [];
  const seen = new Set();
  for (const {grid:raw, keyword, run_at} of rows) {
    const grid = decode(raw);
    if (!Array.isArray(grid?.cells) || !grid.cells.length) continue;
    const signature = grid.gridId ?? runSignature({...grid,keyword});
    if (seen.has(signature)) continue;
    const cells = grid.cells.filter(c => c && !c.error && !c.note && (Array.isArray(c.results) || Array.isArray(c.top) || places(c.position)))
      .map(c => ({ position:places(c.position) ? c.position : null, ...Object.fromEntries(
        ['results','top'].filter(k => Array.isArray(c[k])).map(k => [k, c[k].filter(t => places(t?.rank) && typeof t.title === 'string')]),
      ) })).filter(c => places(c.position) || c.results?.length || c.top?.length);
    if (!cells.length) continue;
    seen.add(signature);
    const view = shareOfVoice({cells}, {domain:host(project.domain),name:project.name});
    const clean = row => row ? {
      business:row.business.slice(0,160), avg_rank:row.avgRank, visibility:row.sov, top3:row.top3, listed:row.cellsListed,
    } : null;
    maps.push({
      label:typeof grid.gridLabel === 'string' ? grid.gridLabel.slice(0,120) : null,
      keyword, observed_on:day(run_at), depth:view.depth, cells:view.cells,
      ours:clean(view.rows.find(r => r.ours)), leaders:view.rows.filter(r => !r.ours).slice(0,3).map(clean),
    });
    if (maps.length === 4) break;
  }
  return maps;
}
