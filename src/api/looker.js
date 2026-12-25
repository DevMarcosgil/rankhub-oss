// Looker Studio connector API (SEO lane S4, spec row #14). Read-only JSON for a Community Connector that lives in
// integrations/looker-studio/ (Apps Script). Registered from inside apiV1Routes, so the /api/v1 Bearer-key auth and the
// per-key rate limit apply; every route is a GET (read scope), tenant-scoped by the key's workspace, and reads stored
// rows only. No route here starts a job, calls DataForSEO or spends anything.
//   GET /api/v1/looker/datasets                            what the connector can offer, with each dataset's fields
//   GET /api/v1/looker/schema?dataset=<id>                 { schema: [Looker Studio field definitions] }
//   GET /api/v1/looker/data?dataset=<id>&project=<id>      { schema, rows: [[...]], next_offset }
//                          &start=YYYY-MM-DD&end=YYYY-MM-DD&fields=a,b&limit=N&offset=N
// Dates in rows are YYYYMMDD strings (Looker Studio's YEAR_MONTH_DAY type).
import { q, one } from '../db.js';

const DATE = { name: 'date', label: 'Date', dataType: 'STRING', semantics: { conceptType: 'DIMENSION', semanticType: 'YEAR_MONTH_DAY' } };
const dim = (name, label, dataType = 'STRING') => ({ name, label, dataType, semantics: { conceptType: 'DIMENSION' } });
const metric = (name, label, agg = 'AVG') => ({ name, label, dataType: 'NUMBER', semantics: { conceptType: 'METRIC' }, defaultAggregationType: agg });

const ymd = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10)).replace(/-/g, '');
const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const json = (v) => { if (v == null) return {}; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return {}; } };

export const DATASETS = {
  rankings: {
    title: 'Keyword rankings',
    about: 'One row per tracked keyword per rank check (Position Tracking). Position is blank when the site was not in the checked depth.',
    source: 'RankHub rank_runs (stored Position Tracking checks)',
    schema: [DATE, dim('keyword', 'Keyword'), dim('device', 'Device'), dim('location_code', 'Location code', 'NUMBER'), metric('position', 'Position', 'AVG'), dim('url', 'Ranking URL'), metric('search_volume', 'Monthly search volume', 'AVG')],
    async rows({ ws, project, start, end, limit, offset }) {
      const rs = await q('SELECT r.run_date, r.keyword, r.device, r.location_code, r.position, r.url, k.volume FROM rank_runs r JOIN projects p ON p.id = r.project_id LEFT JOIN keywords k ON k.id = r.keyword_id WHERE p.workspace_id = ? AND r.project_id = ? AND r.run_date BETWEEN ? AND ? ORDER BY r.run_date, r.id LIMIT ? OFFSET ?', [ws, project, start, end, limit, offset]);
      return rs.map((r) => ({ date: ymd(r.run_date), keyword: r.keyword, device: r.device, location_code: num(r.location_code), position: num(r.position), url: r.url || '', search_volume: num(r.volume) }));
    },
  },
  site_audit: {
    title: 'Site Audit history',
    about: 'One row per finished crawl: health score and issue counts by severity.',
    source: 'RankHub crawls (stored Site Audit crawls)',
    schema: [DATE, dim('crawl_id', 'Crawl id', 'NUMBER'), metric('health_score', 'Health score', 'AVG'), metric('pages_crawled', 'Pages crawled', 'AVG'), metric('errors', 'Errors', 'AVG'), metric('warnings', 'Warnings', 'AVG'), metric('notices', 'Notices', 'AVG'), dim('trigger', 'Started by')],
    async rows({ ws, project, start, end, limit, offset }) {
      const rs = await q('SELECT id, finished_at, health_score, pages_crawled, summary, trigger_kind FROM crawls WHERE workspace_id = ? AND project_id = ? AND state = "done" AND DATE(finished_at) BETWEEN ? AND ? ORDER BY finished_at, id LIMIT ? OFFSET ?', [ws, project, start, end, limit, offset]);
      return rs.map((r) => { const c = json(r.summary).counts || {}; return { date: ymd(r.finished_at), crawl_id: num(r.id), health_score: num(r.health_score), pages_crawled: num(r.pages_crawled), errors: num(c.error), warnings: num(c.warning), notices: num(c.notice), trigger: r.trigger_kind || 'manual' }; });
    },
  },
  ai_visibility: {
    title: 'AI visibility',
    about: 'Per day and AI engine: how many stored prompt runs answered, and how many named the brand or the domain.',
    source: 'RankHub ai_runs (stored AI Visibility prompt runs; failed runs are left out)',
    schema: [DATE, dim('engine', 'AI engine'), metric('runs', 'Answers', 'SUM'), metric('mentions', 'Answers naming the brand or domain', 'SUM')],
    async rows({ ws, project, start, end, limit, offset }) {
      const rs = await q('SELECT DATE(a.run_at) AS d, a.engine, COUNT(*) AS runs, SUM(a.mentions_brand = 1 OR a.mentions_domain = 1) AS mentions FROM ai_runs a JOIN projects p ON p.id = a.project_id WHERE p.workspace_id = ? AND a.project_id = ? AND a.error IS NULL AND DATE(a.run_at) BETWEEN ? AND ? GROUP BY d, a.engine ORDER BY d, a.engine LIMIT ? OFFSET ?', [ws, project, start, end, limit, offset]);
      return rs.map((r) => ({ date: ymd(r.d), engine: r.engine, runs: num(r.runs), mentions: num(r.mentions) }));
    },
  },
  backlink_domains: {
    title: 'Referring domains',
    about: 'The number of referring domains each time the backlink monitor took a snapshot.',
    source: 'RankHub backlink_snapshots (stored backlink monitor snapshots)',
    schema: [DATE, dim('domain', 'Target domain'), metric('referring_domains', 'Referring domains', 'AVG')],
    async rows({ ws, project, start, end, limit, offset }) {
      const rs = await q('SELECT taken_at, domain, domains_count FROM backlink_snapshots WHERE workspace_id = ? AND project_id = ? AND DATE(taken_at) BETWEEN ? AND ? ORDER BY taken_at, id LIMIT ? OFFSET ?', [ws, project, start, end, limit, offset]);
      return rs.map((r) => ({ date: ymd(r.taken_at), domain: r.domain, referring_domains: num(r.domains_count) }));
    },
  },
};

export const ROW_LIMIT_MAX = 5000;
const isoDay = (v, fallback) => { const s = String(v || ''); const m = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(s); return m ? `${m[1]}-${m[2]}-${m[3]}` : fallback; };
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

export function lookerRoutes(app, { sendError }) {
  const info = () => Object.entries(DATASETS).map(([id, d]) => ({ id, title: d.title, about: d.about, source: d.source, cost_usd: 0, fields: d.schema }));
  app.get('/api/v1/looker/datasets', async () => ({ datasets: info(), note: 'Read-only. Every dataset is read from rows RankHub already stored; nothing here runs a check or spends money.' }));
  app.get('/api/v1/looker/schema', async (req, reply) => {
    const d = DATASETS[String(req.query.dataset || '')];
    if (!d) return sendError(reply, 404, 'unknown_dataset', `dataset must be one of: ${Object.keys(DATASETS).join(', ')}`);
    return { dataset: String(req.query.dataset), schema: d.schema };
  });
  app.get('/api/v1/looker/data', async (req, reply) => {
    const id = String(req.query.dataset || '');
    const d = DATASETS[id];
    if (!d) return sendError(reply, 404, 'unknown_dataset', `dataset must be one of: ${Object.keys(DATASETS).join(', ')}`);
    const ws = req.auth.workspace.id;
    let project = Number(req.query.project || 0);
    if (!project) {
      const all = await q('SELECT id FROM projects WHERE workspace_id = ? ORDER BY id LIMIT 2', [ws]);
      if (all.length === 1) project = all[0].id;
    }
    const own = project ? await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [project, ws]) : null;
    if (!own) return sendError(reply, 400, 'project_required', 'Pass project=<id> (GET /api/v1/projects lists them).');
    const start = isoDay(req.query.start, daysAgo(90)); const end = isoDay(req.query.end, daysAgo(0));
    if (start > end) return sendError(reply, 400, 'bad_range', 'start must not be after end.');
    const limit = Math.max(1, Math.min(ROW_LIMIT_MAX, Number(req.query.limit) || 1000));
    const offset = Math.max(0, Math.floor(Number(req.query.offset) || 0));
    const want = String(req.query.fields || '').split(',').map((s) => s.trim()).filter(Boolean);
    const schema = want.length ? want.map((n) => d.schema.find((f) => f.name === n)).filter(Boolean) : d.schema;
    if (want.length && schema.length !== want.length) return sendError(reply, 400, 'unknown_field', `fields must be among: ${d.schema.map((f) => f.name).join(', ')}`);
    // One extra row tells whether another page exists without a COUNT query.
    const got = await d.rows({ ws, project: own.id, start, end, limit: limit + 1, offset });
    const more = got.length > limit;
    const rows = got.slice(0, limit).map((r) => schema.map((f) => (r[f.name] === undefined ? null : r[f.name])));
    return { dataset: id, project: own.id, range: { start, end }, schema, rows, next_offset: more ? offset + limit : null, source: { name: d.source, cost_usd: 0 } };
  });
}
