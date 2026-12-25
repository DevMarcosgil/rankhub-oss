// Traffic > GA4 measurement health (open-seo gap audit 2026-11-12, item 7). Loaded only when SEO_GA4_HEALTH=1.
// Read-only and free: GA4 Admin API (streams, enhanced measurement, key events) and GA4 Data API (arrival, sources)
// through the project's existing Google connection. No write, no DataForSEO call.
import { registerTool } from './registry.js';
import * as google from '../integrations/google.js';
import * as actuals from '../engines/ga4-actuals.js';
import { evaluateGa4Health, ARRIVAL_WINDOW_DAYS } from '../engines/ga4-health.js';
import { googleFailureText, logGoogleFailure } from '../engines/google-safe-error.js';
import { viewKey, cacheGet, cacheSet, CACHE_TTL_MS } from '../engines/seo-view-cache.js';
import { consumeRateLimit } from '../security.js';

const RESULT_LABEL = { pass: 'pass', warn: 'warn', fail: 'fail' };
const TOOL = 'traffic/ga4-health';
const SOURCE_ROW_LIMIT = 10000;

async function build({ workspace, project }) {
  const ready = await actuals.readiness(workspace, project);
  const connectHref = `/traffic/get-started?project=${project.id}`;
  if (!ready.st?.connected || !ready.ga4) {
    return {
      state: 'needs',
      message: ready.st?.connected
        ? `Google is connected, but no GA4 property is picked for ${project.domain}.`
        : 'GA4 measurement health needs the Google connector for this workspace. One read-only Connect Google click.',
      needs: { what: 'a GA4 property for this project (Google connector)', envVar: '', how: 'Traffic → Get Started → pick the GA4 property. Nothing is checked until then.' },
      actions: [{ label: ready.st?.connected ? 'Get Started' : 'Connect Google', href: connectHref }],
    };
  }
  const propertyId = ready.st.connector?.propertyId;
  const scope = { projectId: project.id ?? null };
  const errors = {};
  const fail = (key, where, err) => { logGoogleFailure(`ga4-health:${where}`, err); errors[key] = googleFailureText(err); };

  // Admin API: web streams and their enhanced measurement, key events.
  let streams = null;
  let keyEvents = null;
  try {
    const list = await google.ga4AdminGet(workspace.id, `properties/${propertyId}/dataStreams?pageSize=200`, {});
    const web = (list.dataStreams || []).filter((s) => s.type === 'WEB_DATA_STREAM');
    streams = [];
    for (const s of web) {
      let enhanced = null;
      try {
        const e = await google.ga4AdminGet(workspace.id, `${s.name}/enhancedMeasurementSettings`, {});
        enhanced = { streamEnabled: !!e.streamEnabled, siteSearchEnabled: !!e.siteSearchEnabled };
      } catch (err) {
        fail('enhanced', 'enhanced', err);
      }
      streams.push({ name: s.name, displayName: s.displayName || null, measurementId: s.webStreamData?.measurementId || null, enhanced });
    }
  } catch (err) {
    fail('streams', 'streams', err);
  }
  try {
    const k = await google.ga4AdminGet(workspace.id, `properties/${propertyId}/keyEvents?pageSize=200`, {});
    keyEvents = (k.keyEvents || []).map((x) => ({ eventName: x.eventName || x.name || '(unnamed)' }));
  } catch (err) {
    fail('keyEvents', 'keyEvents', err);
  }

  // Data API: arrival in the last 3 days, and the source/medium mix over 28 days.
  let arrival = null;
  try {
    const recent = await google.ga4RunReportRaw(workspace.id, { dateRanges: [{ startDate: `${ARRIVAL_WINDOW_DAYS}daysAgo`, endDate: 'today' }], metrics: [{ name: 'sessions' }] }, scope);
    arrival = { last3: recent.rows.reduce((s, r) => s + (r.sessions || 0), 0) };
  } catch (err) {
    fail('arrival', 'arrival', err);
  }

  let sourceRows = null;
  let sourcesIncomplete = null;
  let sourceNote = null;
  try {
    const src = await google.ga4RunReportRaw(workspace.id, {
      dateRanges: [{ startDate: '28daysAgo', endDate: 'yesterday' }],
      dimensions: [{ name: 'sessionSourceMedium' }],
      metrics: [{ name: 'sessions' }],
      orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
      limit: SOURCE_ROW_LIMIT,
    }, scope);
    sourceRows = src.rows.map((r) => ({ sessionSourceMedium: r.sessionSourceMedium, sessions: r.sessions || 0 }));
    if (src.rowCount > src.rows.length) {
      sourcesIncomplete = `truncated: ${src.rows.length} of ${src.rowCount} rows read`;
      sourceNote = `The source/medium report was truncated (${src.rows.length} of ${src.rowCount} rows), so the four source checks are not judged.`;
    } else if (src.limited?.sampled || src.limited?.dataLoss) {
      sourcesIncomplete = 'Google marked the data as sampled or limited';
      sourceNote = 'Google marked the source/medium data as sampled or limited, so the four source checks are not judged.';
    }
  } catch (err) {
    fail('sources', 'sources', err);
    sourceRows = null;
    sourcesIncomplete = `read failed: ${errors.sources}`;
    sourceNote = `The source/medium report could not be read (${errors.sources}), so the four source checks are not judged.`;
  }

  const res = evaluateGa4Health({ streams, keyEvents, arrival, sourceRows, sourcesIncomplete, ownDomain: project.domain, errors });
  const rowsOut = res.checks.map((c) => ({ check: c.label, result: RESULT_LABEL[c.result], measured: c.value, rule: c.rule }));
  const notes = [];
  if (Object.keys(errors).some((k) => k !== 'sources')) notes.push(`Some reads failed; those checks show warn, not pass: ${Object.entries(errors).filter(([k]) => k !== 'sources').map(([k, v]) => `${k}: ${v}`).join('; ')}.`);
  if (sourceNote) notes.push(sourceNote);
  const headline = res.verdict === 'pass' ? 'All checks pass' : `${res.counts.fail} fail, ${res.counts.warn} warn`;
  return {
    state: 'ok',
    verdict: { label: headline, tone: res.verdict === 'pass' ? 'good' : res.verdict === 'fail' ? 'bad' : 'warn', why: 'Each check reads a real GA4 or Admin API value; nothing is estimated.' },
    kpis: [
      { label: 'Pass', value: res.counts.pass, sub: `of ${res.checks.length} checks` },
      { label: 'Warn', value: res.counts.warn, sub: 'read the measured value' },
      { label: 'Fail', value: res.counts.fail, sub: 'fix first' },
      { label: 'Sessions (28 days)', value: sourceRows ? res.sourceSessions : '—', sub: `property ${propertyId}` },
    ],
    tables: [
      {
        title: 'Measurement checks',
        columns: [{ key: 'check', label: 'Check' }, { key: 'result', label: 'Result', kind: 'chip' }, { key: 'measured', label: 'Measured' }, { key: 'rule', label: 'Pass / warn / fail rule' }],
        rows: rowsOut,
        note: notes.join(' ') || undefined,
      },
    ],
    source: { name: `GA4 Admin API + Data API (property ${propertyId})`, fetchedAt: new Date().toISOString(), cost: 0, cached: false },
    computed: `Admin API: web data streams, enhanced measurement and site search per stream, key events. Data API: sessions for the last ${ARRIVAL_WINDOW_DAYS} days (${ARRIVAL_WINDOW_DAYS}daysAgo to today; GA4 can lag up to 48 hours, so zero is a warning); sessions by sessionSourceMedium for 28 days (28daysAgo to yesterday), with the four source checks held as not judged when the report is truncated, sampled, limited or unread. Results are kept 15 minutes per project; refresh is allowed once a minute. Ported checks from open-seo (MIT, Ben Senescu): see THIRD_PARTY_NOTICES.md. The own-domain referral and arrival checks are RankHub additions.`,
  };
}

registerTool(TOOL, async ({ workspace, project, input = {} }) => {
  if (!project) return { state: 'empty', message: 'Create a project to pick its GA4 property.', actions: [{ label: 'New project', href: '/projects/new' }] };
  const key = viewKey(TOOL, workspace.id, project.id, true);
  const wantRefresh = input.refresh === '1' || input.refresh === 1;
  const bypass = wantRefresh && (await consumeRateLimit(`ga4-refresh:${TOOL}:${workspace.id}:${project.id}`, { limit: 1, seconds: 60 }));
  const refreshAction = { label: 'Refresh (once a minute)', href: `/traffic/ga4-health?project=${project.id}&refresh=1` };
  const hit = bypass ? null : cacheGet(key);
  if (hit) {
    return { ...hit.vm, source: { ...hit.vm.source, cached: true }, tables: hit.vm.tables, message: `Showing the result cached at ${new Date(hit.at).toISOString()} (kept ${CACHE_TTL_MS / 60000} minutes).`, actions: [...(hit.vm.actions || []), refreshAction] };
  }
  const vm = await build({ workspace, project });
  if (vm.state === 'ok') cacheSet(key, vm);
  return { ...vm, actions: [...(vm.actions || []), refreshAction] };
});
