// GA4 / Search Console actuals for our own projects (Batch G). Labs traffic figures are estimates
// (volume x CTR); for a project whose GA4 property and Search Console site are connected we can show the real
// numbers beside them and the size of the gap ("error band"). $0: Google APIs are free; nothing here calls
// DataForSEO. Every helper returns null instead of throwing, so a Google error never hides the estimate.
import * as google from '../integrations/google.js';

const ORGANIC_FILTER = { filter: { fieldName: 'sessionDefaultChannelGroup', stringFilter: { matchType: 'EXACT', value: 'Organic Search' } } };

// "https://www.site.com/a/b/?x=1#y" or "/a/b/" -> "/a/b" ; root stays "/".
export function normPath(u) {
  let s = String(u || '').trim();
  if (!s) return '';
  s = s.replace(/^https?:\/\/[^/]+/i, '').replace(/[?#].*$/, '');
  if (!s.startsWith('/')) s = `/${s}`;
  s = s.replace(/\/{2,}/g, '/').toLowerCase();
  return s.length > 1 ? s.replace(/\/$/, '') : '/';
}

export function firstFolder(path) {
  const p = normPath(path);
  const seg = p.split('/').filter(Boolean)[0];
  return seg && p.split('/').filter(Boolean).length > 1 ? `/${seg}/` : '/';
}

// Search Console dates: GSC data lags about 2 days, so the window ends 2 days ago.
export function gscWindow(days) {
  const end = new Date(Date.now() - 2 * 86400000);
  const start = new Date(end.getTime() - (Number(days) || 30) * 86400000);
  return { startDate: start.toISOString().slice(0, 10), endDate: end.toISOString().slice(0, 10) };
}

// Which sources are ready for this project: { st, ga4, gsc }.
export async function readiness(workspace, project) {
  if (!workspace || !project) return { st: null, ga4: false, gsc: false };
  try {
    const st = await google.state(workspace.id, project.id ?? null);
    return { st, ga4: !!st.ga4, gsc: !!st.gsc };
  } catch {
    return { st: null, ga4: false, gsc: false };
  }
}

// GA4 organic-search landing pages: Map(path -> { sessions, engaged, keyEvents }) plus totals.
export async function ga4OrganicByPage(workspace, project, range, { limit = 1000 } = {}) {
  try {
    const r = await google.ga4RunReport(workspace.id, {
      dateRanges: [range],
      dimensions: [{ name: 'landingPage' }],
      metrics: [{ name: 'sessions' }, { name: 'engagedSessions' }, { name: 'keyEvents' }],
      dimensionFilter: ORGANIC_FILTER,
      orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
      limit,
    }, { projectId: project.id ?? null });
    const map = new Map();
    let sessions = 0;
    for (const row of r.rows) {
      const p = normPath(row.landingPage);
      if (!p || row.landingPage === '(not set)') continue;
      const cur = map.get(p) || { sessions: 0, engaged: 0, keyEvents: 0 };
      cur.sessions += row.sessions || 0; cur.engaged += row.engagedSessions || 0; cur.keyEvents += row.keyEvents || 0;
      map.set(p, cur);
      sessions += row.sessions || 0;
    }
    return { map, sessions, propertyId: r.propertyId };
  } catch (e) {
    return { error: e.message };
  }
}

// Search Console per page: Map(path -> { clicks, impressions, ctr, position, url }).
export async function gscByPage(workspace, project, days, { rowLimit = 1000 } = {}) {
  try {
    const g = await google.gscQuery(workspace.id, { ...gscWindow(days), dimensions: ['page'], rowLimit }, { projectId: project.id ?? null });
    const map = new Map();
    for (const row of g.rows) {
      const p = normPath(row.page);
      if (!p) continue;
      const cur = map.get(p);
      if (!cur) { map.set(p, { url: row.page, clicks: row.clicks || 0, impressions: row.impressions || 0, posSum: (row.position || 0) * (row.impressions || 0) }); continue; }
      cur.clicks += row.clicks || 0; cur.impressions += row.impressions || 0; cur.posSum += (row.position || 0) * (row.impressions || 0);
    }
    for (const v of map.values()) { v.ctr = v.impressions ? v.clicks / v.impressions : 0; v.position = v.impressions ? v.posSum / v.impressions : null; delete v.posSum; }
    return { map, siteUrl: g.siteUrl };
  } catch (e) {
    return { error: e.message };
  }
}

// Error band: how far a monthly Labs estimate sits from the real organic sessions (scaled to 30 days).
// ratio = estimate / actual. 1.0 = spot on; 0.25 = Labs shows a quarter of the real traffic.
export function errorBand(estimateMonthly, actualSessions, days) {
  const d = Number(days) || 30;
  if (estimateMonthly == null || actualSessions == null) return null;
  const actualMonthly = Math.round((Number(actualSessions) * 30) / d);
  if (!actualMonthly) return { actualMonthly, ratio: null, label: 'no GA4 organic sessions in the window, so no ratio' };
  const ratio = Math.round((Number(estimateMonthly) / actualMonthly) * 100) / 100;
  const pctOff = Math.round((ratio - 1) * 100);
  const label = pctOff === 0 ? 'Labs estimate matches GA4' : `Labs estimate is ${Math.abs(pctOff)}% ${pctOff > 0 ? 'above' : 'below'} GA4 organic sessions`;
  return { actualMonthly, ratio, label };
}

export const fmtRatio = (b) => (b && b.ratio != null ? `x${b.ratio}` : '—');
