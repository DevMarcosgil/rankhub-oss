// Screen observations, never infer protected characteristics or unobserved sales.
// Group only offices on the same side. A missing brokerage is never a competitor.
import { areaKey } from './realty-import.js';
const pct = (n, all) => Math.round(n * 10000 / all) / 100;
function concentration(rows, column) {
  const groups = new Map();
  let named = 0;
  for (const row of rows) {
    const name = row[column];
    if (!name) continue;
    const key = areaKey(name);
    const entry = groups.get(key) || { name, count: 0 };
    entry.count++;
    groups.set(key, entry);
    named++;
  }
  const offices = [...groups.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  const enough = named >= 10 && named >= rows.length * 0.8;
  const info = { named, unknown: rows.length - named, offices: groups.size, topPct: null, top3Pct: null, hhi: null, leaders: [] };
  if (!enough) return info;
  const leaders = offices.slice(0, 5).map(g => ({ ...g, pct: pct(g.count, named) }));
  return {
    ...info, leaders, topPct: leaders[0].pct,
    top3Pct: pct(leaders.slice(0, 3).reduce((sum, g) => sum + g.count, 0), named),
    hhi: Math.round(10000 * offices.reduce((sum, g) => sum + g.count * g.count, 0) / (named * named))
  };
}
export function annualInsights(yearRows, times, covered, names) {
  if (!covered) return { competition: null, momentum: null, opening: null };
  const competition = names ? { listing: concentration(yearRows, 'list_office'), buyer: concentration(yearRows, 'buy_office') } : null;
  const recent = yearRows.filter(r => r.saleMonth >= times[9]).length;
  const prior = yearRows.filter(r => r.saleMonth >= times[6] && r.saleMonth < times[9]).length;
  const momentum = { recent, prior, change: recent - prior };
  const result = { competition, momentum, opening: null };
  if (!competition || competition.listing.hhi == null) return result;
  const { hhi, topPct } = competition.listing;
  const qualified = recent >= 5 && recent > prior && hhi <= 2500 && topPct <= 40;
  const title = qualified ? 'Review a growing, dispersed listing market' : recent < 5 ? 'Wait for a larger sample' :
    recent <= prior ? 'Check seasonal demand' : 'Review established listing offices';
  const detail = recent + ' closings in the latest three months versus ' + prior + ' in the prior three. The largest named listing office accounted for ' + topPct + '% of attributed sides over the year.';
  const action = qualified ? 'Verify current inventory and seasonality. Test one seller education guide and track qualified inquiries.' :
    'Review a longer series and the share of missing office credits before allocating a budget.';
  return { ...result, opening: { qualified, title, detail, action } };
}
