// Position Tracking additions, lane S2 (2026-10-17): AI Overview citation and local-pack ownership, the per-project check
// settings with their cost, the other-engine (Bing) tab, keyword clusters by SERP overlap, and the location picker.
// Helpers for tools/seo-engines.js (`seo/position-tracking`); no tool of its own is registered here. Everything on these
// tabs reads stored data ($0). The only paid thing is the existing "Check rankings now" POST, priced on its button.
import { q, one } from '../db.js';
import { toDateStr, parseMaybe, normalizeDomain } from '../engines/ranktrack.js';
import { FEATURE_ALERT_LABELS } from '../engines/serp-ownership.js';
import { listFeatureAlerts } from '../engines/rank-feature-alerts.js';
import { rankSettings, cleanRankSettings, quoteChecks, DEPTH_CHOICES, ENGINE_CHOICES, SCHEDULES, SERP_PAGE_USD } from '../engines/rank-settings.js';
import { clusterBySerp, MIN_SHARED_CHOICES, DEFAULT_MIN_SHARED } from '../engines/serp-cluster.js';
import { searchLocations, refreshLocations, listStatus, resolveLocation, PICKER_TYPES } from '../data/location-list.js';
import { TOWN_LOCATIONS } from '../data/locations.js';
import { can } from '../security.js';

const json = parseMaybe;
const fmtDate = (d) => toDateStr(d) || '—';
const pctOf = (n, d) => (d ? Math.round((n / d) * 1000) / 10 : null);

// Cell text for the rankings table. null aio_cited with the feature present = "yes": the block exists but we did not
// measure it (regular endpoint, or the AI Overview was not loaded), which is never reported as "not cited".
export function aioCell(run, f = {}) {
  if (run && run.aio_cited != null) return Number(run.aio_cited) === 1 ? 'cited' : 'not cited';
  return f.ai_overview ? 'yes' : '';
}
export function packCell(run, f = {}) {
  if (run && run.pack_position != null) return Number(run.pack_position) > 0 ? `#${Number(run.pack_position)}` : 'not listed';
  return f.local_pack ? 'yes' : '';
}

// ---------- AI Overview & local pack tab ----------
export async function ownershipView({ common, project, workspace, latestRows, inScope, kwById, locationOf, settings, days }) {
  const measured = latestRows.filter((r) => r.aio_cited != null || r.pack_position != null || json(r.own_serp, null));
  const aioShown = latestRows.filter((r) => json(r.serp_features, {}).ai_overview);
  const aioLoaded = latestRows.filter((r) => r.aio_cited != null);
  const aioCited = aioLoaded.filter((r) => Number(r.aio_cited) === 1);
  const packShown = latestRows.filter((r) => r.pack_position != null);
  const packOurs = packShown.filter((r) => Number(r.pack_position) > 0);

  // Per stored day: share of loaded AI Overviews that cite us, and share of local packs that list us.
  const byDay = new Map();
  for (const r of inScope) {
    const d = fmtDate(r.run_date);
    const o = byDay.get(d) || { aio: 0, aioOurs: 0, pack: 0, packOurs: 0 };
    if (r.aio_cited != null) { o.aio++; if (Number(r.aio_cited) === 1) o.aioOurs++; }
    if (r.pack_position != null) { o.pack++; if (Number(r.pack_position) > 0) o.packOurs++; }
    byDay.set(d, o);
  }
  const labels = [...byDay.keys()].sort().filter((d) => byDay.get(d).aio || byDay.get(d).pack);
  const charts = labels.length >= 1 ? [{
    id: 'own-share', type: 'line', title: 'Ownership over time',
    labels,
    datasets: [
      { label: 'AI Overviews citing us %', data: labels.map((d) => pctOf(byDay.get(d).aioOurs, byDay.get(d).aio)) },
      { label: 'Local packs listing us %', data: labels.map((d) => pctOf(byDay.get(d).packOurs, byDay.get(d).pack)) },
    ],
    note: 'One point per stored run day: of the SERPs that showed the feature that day, the share where we are cited or listed. A day with no AI Overview or local pack in any tracked SERP has no point.',
  }] : [];

  const rows = latestRows.map((r) => {
    const own = json(r.own_serp, null) || {};
    const k = kwById.get(r.keyword_id);
    const aio = own.aio || {};
    const pack = own.pack || {};
    return {
      keyword: r.keyword, location: locationOf(k, r), device: r.device,
      position: r.position ?? '',
      aio: aioCell(r, json(r.serp_features, {})),
      aioRank: aio.our_rank ?? '',
      aioUrl: (aio.our_urls || [])[0] || '',
      aioOthers: (aio.refs || []).filter((x) => x.domain && x.domain !== normalizeDomain(project.domain)).slice(0, 3).map((x) => x.domain).join(', '),
      pack: packCell(r, json(r.serp_features, {})),
      packTop: (pack.slots || []).slice(0, 3).map((s) => `${s.rank}. ${s.title || s.domain || '?'}${s.ours ? ' (us)' : ''}`).join(' · '),
      checked: fmtDate(r.run_date),
    };
  }).sort((a, b) => (a.aio === 'not cited' ? 0 : 1) - (b.aio === 'not cited' ? 0 : 1) || String(a.keyword).localeCompare(String(b.keyword)));

  const alerts = await listFeatureAlerts(workspace.id, project.id, { days: Math.max(days, 30) });
  const alertTable = {
    title: `AI Overview and local pack changes (${alerts.length})`,
    columns: [{ key: 'run_date', label: 'Run day' }, { key: 'keyword', label: 'Keyword' }, { key: 'location', label: 'Location' }, { key: 'device', label: 'Device' }, { key: 'what', label: 'What changed' }, { key: 'detail', label: 'Detail' }],
    rows: alerts.map((a) => ({
      run_date: fmtDate(a.run_date), keyword: a.keyword, location: a.location || '', device: a.device,
      what: FEATURE_ALERT_LABELS[a.kind] || a.kind,
      detail: a.kind === 'pack_moved' ? `slot ${a.from_val} to ${a.to_val}` : a.kind === 'pack_gained' ? `slot ${a.to_val}` : a.kind === 'pack_lost' ? `was slot ${a.from_val}` : '',
    })),
    note: alerts.length ? 'Written by each rank check by comparing it with the keyword\'s previous stored run. In-app only; nothing is emailed (turn alerts on or off under Alerts & Digests > Rankings).' : 'No change yet. A change needs two measured runs of the same keyword.',
  };

  const table = {
    title: `Ownership per keyword (${rows.length})`,
    columns: [
      { key: 'keyword', label: 'Keyword' }, { key: 'location', label: 'Location' }, { key: 'device', label: 'Device' }, { key: 'position', label: 'Organic', align: 'right' },
      { key: 'aio', label: 'AI Overview' }, { key: 'aioRank', label: 'Our source #', align: 'right' }, { key: 'aioUrl', label: 'Our cited URL', kind: 'url' }, { key: 'aioOthers', label: 'Other sources' },
      { key: 'pack', label: 'Local pack' }, { key: 'packTop', label: 'Pack top 3' }, { key: 'checked', label: 'Checked' },
    ],
    rows,
    note: 'AI Overview "cited" = our domain is one of the AI Overview\'s source references or in-text links (domain match, with or without www). "not cited" = the content was loaded and we are not in it. "yes" = a block was shown but its content was not loaded, so citation is unknown. Local pack "#n" = our business holds that slot (matched by domain, Google place id or exact business name), "not listed" = a pack was shown and we are not in it.',
  };

  const noData = !measured.length;
  return {
    ...common,
    state: noData ? 'collecting' : common.state,
    message: noData ? (settings.ownership
      ? 'No ownership data stored yet. Checks run before ownership tracking was on carry only "a feature was shown". The next rank check records whether we are cited and listed.'
      : 'Ownership tracking is off for this project (Settings & cost tab), so checks use the regular SERP endpoint, which has no AI Overview or local pack detail.') : common.message,
    kpis: [
      { label: 'AI Overview shown', value: aioShown.length, sub: `of ${latestRows.length} latest SERPs` },
      { label: 'AI Overview cites us', value: aioLoaded.length ? `${aioCited.length} of ${aioLoaded.length}` : '—', sub: aioLoaded.length ? `${pctOf(aioCited.length, aioLoaded.length)}% of loaded AI Overviews${aioShown.length > aioLoaded.length ? ` · ${aioShown.length - aioLoaded.length} not loaded (unknown)` : ''}` : 'no loaded AI Overview yet' },
      { label: 'Local pack shown', value: packShown.length, sub: `of ${latestRows.length} latest SERPs` },
      { label: 'We hold a pack slot', value: packShown.length ? `${packOurs.length} of ${packShown.length}` : '—', sub: packShown.length ? `${pctOf(packOurs.length, packShown.length)}% of local packs` : 'no local pack seen yet' },
    ],
    charts,
    tables: [table, alertTable],
    source: { ...common.source, name: `DataForSEO SERP (serp/google/organic/live/advanced, depth ${settings.depth}${settings.aioLoad ? ', AI Overview loaded' : ''}) · RankHub database (rank_runs)` },
  };
}

// ---------- Other engines tab (Bing) ----------
export async function enginesView({ common, project, workspace, latestRows, kwById, locationOf, settings }) {
  const rows = await q(
    `SELECT e.* FROM rank_engine_runs e JOIN (SELECT keyword_id, engine, MAX(run_date) AS d FROM rank_engine_runs WHERE workspace_id = ? AND project_id = ? GROUP BY keyword_id, engine) m
       ON m.keyword_id = e.keyword_id AND m.engine = e.engine AND m.d = e.run_date WHERE e.workspace_id = ? AND e.project_id = ?`,
    [workspace.id, project.id, workspace.id, project.id],
  ).catch(() => []);
  const google = new Map(latestRows.map((r) => [r.keyword_id, r]));
  const table = {
    title: `Google vs other engines (${rows.length})`,
    columns: [
      { key: 'keyword', label: 'Keyword' }, { key: 'location', label: 'Location' }, { key: 'device', label: 'Device' }, { key: 'engine', label: 'Engine' },
      { key: 'google', label: 'Google', align: 'right' }, { key: 'position', label: 'Other engine', align: 'right' }, { key: 'url', label: 'Ranking URL', kind: 'url' },
      { key: 'aio', label: 'AI Overview' }, { key: 'pack', label: 'Local pack' }, { key: 'checked', label: 'Checked' },
    ],
    rows: rows.map((e) => {
      const g = google.get(e.keyword_id);
      const k = kwById.get(e.keyword_id);
      const f = json(e.serp_features, {});
      return { keyword: e.keyword, location: locationOf(k, e), device: e.device, engine: ENGINE_CHOICES[e.engine]?.label || e.engine, google: g ? (g.position ?? `>${settings.depth}`) : '', position: e.position ?? `>${settings.depth}`, url: e.url || '', aio: aioCell(e, f), pack: packCell(e, f), checked: fmtDate(e.run_date) };
    }),
    note: 'Bing positions come from the same keyword, location and device as the Google check, fetched after it (DataForSEO serp/bing/organic/live/advanced). Google data and every other tab are unchanged.',
  };
  const both = rows.filter((e) => e.position != null && google.get(e.keyword_id)?.position != null);
  const avg = (xs) => (xs.length ? Math.round((xs.reduce((s, n) => s + n, 0) / xs.length) * 10) / 10 : null);
  const enabled = settings.engines.length > 0;
  return {
    ...common,
    state: rows.length ? common.state : 'collecting',
    message: rows.length ? common.message : (enabled ? 'Bing is on for this project. Positions appear after the next rank check.' : 'No second engine is on. Turn Bing on under Settings & cost; each check then costs extra, shown there before you save.'),
    kpis: [
      { label: 'Engines on', value: enabled ? settings.engines.map((e) => ENGINE_CHOICES[e].label).join(', ') : 'Google only' },
      { label: 'Keywords with a Bing check', value: rows.length },
      { label: 'Avg Google (same keywords)', value: both.length ? avg(both.map((e) => google.get(e.keyword_id).position)) : '—', sub: both.length ? `${both.length} keywords ranking on both` : 'needs a keyword ranking on both' },
      { label: 'Avg Bing (same keywords)', value: both.length ? avg(both.map((e) => e.position)) : '—' },
    ],
    tables: [table],
    source: { name: 'DataForSEO SERP (serp/bing/organic/live/advanced) · RankHub database (rank_engine_runs)', fetchedAt: new Date(), cost: 0, cached: true },
  };
}

// ---------- Clusters tab (SERP overlap, stored top-10s) ----------
export function clustersView({ common, latestRows, volumeById, query }) {
  const minShared = Number(query?.shared) || DEFAULT_MIN_SHARED;
  const res = clusterBySerp(latestRows, { minShared, volumeById });
  const table = {
    title: `Clusters (${res.clusters.length})`,
    columns: [{ key: 'cluster', label: 'Head keyword' }, { key: 'keywords', label: 'Keywords', align: 'right' }, { key: 'volume', label: 'Volume', align: 'right', kind: 'int' }, { key: 'members', label: 'Also in the cluster (shared top-10 URLs)' }, { key: 'where', label: 'Location · device' }, { key: 'urls', label: 'Shared URLs' }],
    rows: res.clusters.map((c) => ({ cluster: c.head.keyword, keywords: c.keywords, volume: c.volume, members: c.members.map((m) => `${m.keyword} (${m.shared})`).join(' · '), where: `${c.loc_name || c.location_code} · ${c.device}`, urls: c.sharedUrls.join(' · ') })),
    note: `Two keywords are grouped when at least ${res.minShared} of the same URLs rank in both top 10s (stored from your rank checks, same location and device). The cluster head is the highest-volume keyword; every other keyword is compared with the head, so groups do not chain. One page per cluster is the usual rule: write or fix the page for the head keyword. $0: no new SERP call.`,
  };
  const singleTable = {
    title: `Keywords on their own (${res.singles.length})`,
    columns: [{ key: 'keyword', label: 'Keyword' }, { key: 'volume', label: 'Volume', align: 'right', kind: 'int' }, { key: 'position', label: 'Position', align: 'right' }],
    rows: res.singles.map((s) => ({ keyword: s.keyword, volume: s.volume || '', position: s.position ?? '' })),
    note: 'No other tracked keyword shares enough top-10 URLs with these.',
  };
  const actions = MIN_SHARED_CHOICES.map((n) => ({ label: `Shared URLs: ${n}${n === res.minShared ? ' (current)' : ''}`, href: `/seo/position-tracking?project=${query?.project || ''}&tab=clusters&shared=${n}` }));
  return {
    ...common,
    state: res.compared ? common.state : 'collecting',
    message: res.compared ? common.message : (res.hidden ? `Google hid the page links in ${res.hidden} stored top 10${res.hidden === 1 ? '' : 's'} (goto links), so too few results can be compared. Clusters appear when the next rank checks store comparable results.` : 'Clusters need stored top-10 results. They appear after a rank check.'),
    kpis: [
      { label: 'Clusters', value: res.clusters.length, sub: `${res.clusters.reduce((s, c) => s + c.keywords, 0)} keywords grouped` },
      { label: 'Keywords on their own', value: res.singles.length },
      { label: 'Threshold', value: `${res.minShared} URLs`, sub: 'shared in both top 10s' },
      { label: 'Without a stored SERP', value: res.withoutSerp - (res.hidden || 0) },
      ...(res.hidden ? [{ label: 'Page links hidden by Google', value: res.hidden, sub: 'top 10 stored, too few results to compare' }] : []),
    ],
    tables: [table, singleTable],
    actions: [...(common.actions || []), ...actions],
    source: { name: 'RankHub database (rank_runs.top10, latest run per keyword)', fetchedAt: new Date(), cost: 0, cached: true },
  };
}

// ---------- Settings & cost ----------
export function settingsPanel({ project, workspace, keywordCount, notChecked }) {
  const settings = rankSettings(project, { workspacePlan: workspace.plan });
  const quote = quoteChecks(settings, keywordCount);
  // The same project with each choice flipped, so the page can show what each switch costs before anyone saves it.
  const depthOptions = DEPTH_CHOICES.map((d) => ({ depth: d, ...quoteChecks({ ...settings, depth: d }, keywordCount) }));
  return {
    settings, quote, keywordCount, notChecked,
    depthChoices: DEPTH_CHOICES, depthOptions, schedules: SCHEDULES,
    engineChoices: Object.entries(ENGINE_CHOICES).map(([key, v]) => ({ key, label: v.label })),
    pageUsd: SERP_PAGE_USD,
    priceSource: 'DataForSEO price pages read 2026-10-17: live mode $0.002 per SERP page of up to 10 results (Google and Bing, regular and advanced alike); the AI Overview load adds one more $0.002 and is returned when the SERP has none. Stored costs are what the vendor reports.',
  };
}

export async function saveSettings({ req, project, workspace }) {
  if (!can(req.auth, 'write')) return 'Your role cannot change tracking settings.';
  const b = req.query || {};
  const clean = cleanRankSettings(b);
  const before = rankSettings(project, { workspacePlan: workspace.plan });
  if (clean.schedule !== 'off' && clean.schedule !== before.schedule && !['yes', '1', 'on', 'true'].includes(String(b.confirm || '').toLowerCase())) {
    return 'Not saved: tick the box to confirm that scheduled checks use your data allowance.';
  }
  const row = await one('SELECT settings FROM projects WHERE id = ? AND workspace_id = ?', [project.id, workspace.id]);
  if (!row) return 'Project not found.';
  const cur = json(row.settings, {}) || {};
  await q('UPDATE projects SET settings = ? WHERE id = ? AND workspace_id = ?', [JSON.stringify({ ...cur, rank_schedule: clean.schedule, rank_track: clean.track }), project.id, workspace.id]);
  project.settings = JSON.stringify({ ...cur, rank_schedule: clean.schedule, rank_track: clean.track });
  const now = rankSettings(project, { workspacePlan: workspace.plan });
  return `Saved: schedule ${now.schedule}, depth ${now.depth}, ${now.ownership ? `AI Overview and local pack tracking on${now.aioLoad ? ' (AI Overview loaded)' : ''}` : 'ownership tracking off'}${now.engines.length ? `, also ${now.engines.map((e) => ENGINE_CHOICES[e].label).join(', ')}` : ''}. Nothing was checked or charged; the next check uses these settings.`;
}

// ---------- Location picker ----------
export async function locationPicker({ req, project }) {
  const term = String(req.query?.loc_q || '').trim();
  const types = [].concat(req.query?.loc_type || []).map(String).filter((t) => PICKER_TYPES.includes(t));
  const status = await listStatus('google', 'US');
  const result = term ? await searchLocations(term, { types, limit: 40 }) : { rows: [], source: null, note: null };
  return {
    term, types, status, result, townLocations: TOWN_LOCATIONS, pickerTypes: PICKER_TYPES,
    searchHref: `/seo/position-tracking?project=${project.id}`,
    canRefresh: true,
  };
}

// POST ?action=refresh-locations: the free vendor list into the cache (needs the DataForSEO login, costs $0).
export async function refreshLocationList({ req }) {
  if (!can(req.auth, 'write')) return 'Your role cannot load the location list.';
  try {
    const r = await refreshLocations({ engine: 'google', country: 'us' });
    await refreshLocations({ engine: 'bing', country: 'us' }).catch(() => null);
    return `Loaded ${r.saved} DataForSEO locations for the United States. The list is free; nothing was charged.`;
  } catch (e) {
    return e.code === 'needs_credentials' ? 'The location list needs the DataForSEO login (DATAFORSEO_LOGIN / DATAFORSEO_PASSWORD) on the server. Until then the built-in list is used.' : `Could not load the location list: ${e.message}`;
  }
}

// Picked codes -> verified locations only (built-in or in the cache); an unverified code is dropped, never used.
export async function verifyPickedCodes(codes) {
  const out = [];
  for (const c of [...new Set([].concat(codes || []).map(Number).filter(Boolean))]) {
    const loc = await resolveLocation(c);
    if (loc) out.push(loc);
  }
  return out;
}
