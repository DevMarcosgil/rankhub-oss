// Caller checks actor access. This is a scoped read only. Never start a crawl,
// unseal connector settings or return site copy, provider payloads or URLs.
import { createHash } from 'node:crypto';
import { one, q } from '../db.js';
import { healthChecks, parseWebAddress } from './website-health-checks.js';

const validId = value => ['string', 'number'].includes(typeof value)
  && /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value));

const projectQuery = `SELECT p.workspace_id,p.id,p.domain, c.status AS google_status,
    t.site_url AS search_target, t.property_id REGEXP '^[0-9]+$' AS analytics_target,
    t.updated_at AS target_at, c.updated_at AS connector_at
  FROM projects p
  LEFT JOIN connectors c ON c.workspace_id=p.workspace_id AND c.kind='google'
  LEFT JOIN google_project_targets t ON t.workspace_id=p.workspace_id AND t.project_id=p.id
  WHERE p.workspace_id=? AND p.id=?`;

// Match the published root page ordering in sites/serve.js. Never fall back
// to editable page copy, including after a site has been unpublished.
const managedQuery = `SELECT s.id,s.status,s.published_at,d.domain,d.status AS dns_status,d.ssl_status,d.last_check_at,
    LENGTH(TRIM(COALESCE(h.published_title,'')))>0 AS has_title,
    CASE WHEN JSON_VALID(s.published_settings) THEN JSON_EXTRACT(s.published_settings,'$.seo') END AS site_seo,
    CASE WHEN JSON_VALID(h.published_content) THEN JSON_EXTRACT(h.published_content,'$.seo') END AS page_seo,
    CASE WHEN JSON_VALID(h.published_content) THEN JSON_EXTRACT(h.published_content,'$.sections') END AS sections
  FROM site_sites s
  LEFT JOIN site_domains d ON d.site_id=s.id AND d.workspace_id=s.workspace_id AND d.project_id=s.project_id AND d.portal=0
  LEFT JOIN site_pages h ON h.id=(SELECT h2.id FROM site_pages h2
    WHERE h2.site_id=s.id AND h2.workspace_id=s.workspace_id AND h2.project_id=s.project_id
      AND s.status='published' AND h2.published_content IS NOT NULL ORDER BY h2.position,h2.id LIMIT 1)
  WHERE s.workspace_id=? AND s.project_id=? AND s.archived_at IS NULL
  ORDER BY s.id,d.id`;

// Only retrieve root URLs on registered hosts. A crawl can belong to a
// different host, start deep in a site or be an incomplete run. Old crawl
// records with no explicit workspace still require the owning project.
const auditsQuery = `SELECT page.crawl_id,page.url,page.final_url,page.status,page.error IS NOT NULL AS failed,
    page.fetched_at,page.content_type,page.too_large,page.load_ms,page.ttfb_ms,page.noindex,page.mixed_content,
    LENGTH(TRIM(COALESCE(page.title,'')))>0 AS has_title,
    LENGTH(TRIM(COALESCE(page.meta_description,'')))>0 AS has_description,
    JSON_EXTRACT(page.extra,'$.schema') AS markup, JSON_EXTRACT(page.extra,'$.insecureForms') AS insecure_forms,
    JSON_EXTRACT(c.summary,'$.home') AS home, JSON_EXTRACT(c.summary,'$.tls') AS tls,
    JSON_EXTRACT(c.summary,'$.robotsTxt') AS robots, JSON_EXTRACT(c.summary,'$.robotsStar') AS rules,
    JSON_EXTRACT(c.summary,'$.sitemap') AS sitemap, JSON_EXTRACT(c.summary,'$.sitemapUrls') AS sitemap_count,
    JSON_EXTRACT(psi.result,'$.lcp.value') AS lcp, psi.fetched_at AS psi_at
  FROM (
    SELECT cp.id,p.workspace_id,p.id AS project_id, ROW_NUMBER() OVER (PARTITION BY cp.url ORDER BY cp.fetched_at DESC,cp.id DESC) AS seq
    FROM projects p JOIN crawls run ON run.project_id=p.id AND (run.workspace_id=p.workspace_id OR run.workspace_id IS NULL)
    JOIN crawl_pages cp ON cp.crawl_id=run.id
    WHERE p.workspace_id=? AND p.id=? AND run.state='done' AND cp.depth=0 AND cp.url IN (?)
  ) newest
  JOIN crawl_pages page ON page.id=newest.id
  LEFT JOIN crawls c ON newest.seq=1 AND c.id=page.crawl_id AND c.project_id=newest.project_id
    AND (c.workspace_id=newest.workspace_id OR c.workspace_id IS NULL)
  LEFT JOIN audit_psi_pages psi ON psi.id=(SELECT x.id FROM audit_psi_pages x
    WHERE x.crawl_id=c.id AND x.url=page.url AND x.strategy='mobile' AND x.error IS NULL ORDER BY x.fetched_at DESC,x.id DESC LIMIT 1)
  WHERE newest.seq=1 OR (newest.seq<=12 AND page.fetched_at BETWEEN UTC_TIMESTAMP() - INTERVAL 30 DAY AND UTC_TIMESTAMP()) ORDER BY page.fetched_at DESC,page.id DESC`;

function parse(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

function siteRegistry(project, managed, wp) {
  const sites = new Map();
  function register(host, fields) {
    const id = host || 'native:' + fields.native.id;
    const key = createHash('sha256').update([project.workspace_id,project.id,id].join(':')).digest('hex').slice(0, 24);
    sites.set(id, { ...sites.get(id), key, host, ...fields });
  }
  const primary = parseWebAddress(project.domain, true)?.hostname;
  if (primary) register(primary, {primary:true});
  for (const row of managed) {
    const host = parseWebAddress(row.domain, true)?.hostname || null;
    register(host, { native:{...row, siteSeo:parse(row.site_seo), pageSeo:parse(row.page_seo), sections:parse(row.sections)} });
  }
  const wordpress = parseWebAddress(wp?.site_url, true)?.hostname;
  if (wordpress) register(wordpress, {wp});
  return sites;
}

async function attachAudits(sites, params) {
  const urls = [...sites.values()].flatMap(({host}) => host
    ? ['https://','http://'].flatMap(scheme => [scheme + host + '/', scheme + host]) : []);
  if (!urls.length) return;
  for (const row of await q(auditsQuery, [...params, urls])) {
    const url = parseWebAddress(row.url);
    const site = sites.get(url?.hostname);
    if (!site) continue;
    // At most one sample per crawl. Never expose the destination, query string or raw error.
    const final = parseWebAddress(row.final_url || row.url);
    const at = new Date(row.fetched_at).getTime();
    const age = Date.now() - at;
    site.samples ??= new Map();
    if (row.fetched_at && age>=0 && age<=30*86400000 && site.samples.size<12 && !site.samples.has(row.crawl_id)) {
      const same = final && final.hostname.replace(/^www\./,'')===site.host.replace(/^www\./,'');
      const http = row.status>=100 && row.status<=599 ? row.status : null;
      const outcome = row.failed || !http || http>=400 ? 'failed' : !same || http>=300 ? 'redirect'
        : http<200 || http===204 ? 'empty' : 'reached';
      site.samples.set(row.crawl_id,{ at:new Date(at).toISOString(),http,outcome,
        loadMs:outcome==='reached' && row.load_ms>0 ? row.load_ms : null });
    }
    if (site.audit) continue;
    const home = parseWebAddress(parse(row.home));
    const matching = home && home.origin === url.origin && home.pathname === '/' && !home.search;
    site.audit = { ...row, url, final, lcp:parse(row.lcp),
      markup:parse(row.markup), insecureForms:parse(row.insecure_forms),
      tls:matching && parse(row.tls), robots:matching && parse(row.robots), rules:matching && parse(row.rules),
      sitemap:matching && parse(row.sitemap), sitemapCount:matching && parse(row.sitemap_count) };
  }
}

export async function websiteHealth({workspaceId, projectId} = {}) {
  const params = [workspaceId, projectId];
  const project = params.every(validId) && await one(projectQuery, params.map(Number));
  if (!project) throw Object.assign(new Error('Business not found.'), {statusCode:404});
  const [managed, wp] = await Promise.all([
    q(managedQuery, params),
    one(`SELECT site_url,last_status,last_tested_at FROM seo_site_connections
      WHERE workspace_id=? AND project_id=? AND adapter_type='wordpress_rest'`, params),
  ]);
  const sites = siteRegistry(project, managed, wp);
  await attachAudits(sites, params);
  const now = Date.now();
  return {sites:[...sites.values()].map(site => ({
    key:site.key, host:site.host, label:site.host || 'RankHub site #' + site.native.id,
    observations:[...(site.samples?.values() || [])],
    checks:healthChecks(site, project, now),
  }))};
}
