// Google OAuth (GA4 Data API + Search Console) per workspace. Tokens live in the
// connectors table (kind 'google', config JSON: refresh_token, access_token, expires_at,
// properties[], sites[], targets{ <projectId>: { propertyId, siteUrl } }). The OAuth token is per
// workspace; the GA4 property and Search Console site are picked per PROJECT (one workspace holds
// several sites). Legacy workspace-level propertyId/siteUrl is read only while no project has a pick
// (migration 037 moved it onto the first project). Env: GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET.
// Every reader returns a 'needs' object instead of throwing when not connected.
import crypto from 'node:crypto';
import { config } from '../config.js';
import { q, one } from '../db.js';
import { seal, unseal } from '../vault.js';
import { currentContext } from '../context.js';
import { ownedProject } from '../connections.js';

// drive (2026-10-04, Marcos): full Drive so job files land in his existing "02 Project Bids and Completed Work"
// <JobID> folders (drive.file cannot write into folders RankHub did not create). Existing connections need one re-consent.
const SCOPES = ['https://www.googleapis.com/auth/analytics.readonly', 'https://www.googleapis.com/auth/webmasters.readonly', 'https://www.googleapis.com/auth/drive'];
const AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN = 'https://oauth2.googleapis.com/token';

export function isConfigured() {
  return !!(config.google.clientId && config.google.clientSecret);
}

export function redirectUri() {
  return `${config.appUrl}/connect/google/callback`;
}

export function needsEnv() {
  return { what: 'a Google OAuth client for GA4 + Search Console', envVar: 'GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET', how: `Google Cloud Console -> APIs & Services -> Credentials -> OAuth client (Web), redirect URI ${redirectUri()}. Enable the Google Analytics Data API, Analytics Admin API and Search Console API.` };
}

export function needsConnect() {
  return { what: 'the Google connector for this workspace', envVar: '', how: 'Traffic -> Get Started -> "Connect Google" and grant read-only access to GA4 and Search Console.' };
}

// State ties the OAuth round-trip to one workspace + user; HMAC with the session secret.
function secret() { return config.sessionSecret || 'dev-secret-not-for-production'; }
export function signState(payload) {
  const body = Buffer.from(JSON.stringify({ ...payload, exp: Date.now() + 15 * 60 * 1000 })).toString('base64url');
  return `${body}.${crypto.createHmac('sha256', secret()).update(body).digest('base64url')}`;
}
export function readState(state) {
  const [body, mac] = String(state || '').split('.');
  if (!body || !mac) return null;
  const expect = crypto.createHmac('sha256', secret()).update(body).digest('base64url');
  if (mac.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expect))) return null;
  try { const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); return p.exp > Date.now() ? p : null; } catch { return null; }
}

// gmail (lsa-leads-2026-10-06): gmail.readonly is asked for only when an owner turned on "Google LSA leads" for a
// project of this workspace (the route passes gmail: true); it reads the Local Services lead emails, nothing else.
export const GMAIL_READONLY = 'https://www.googleapis.com/auth/gmail.readonly';
export function scopesFor({ gmail = false } = {}) { return gmail ? [...SCOPES, GMAIL_READONLY] : [...SCOPES]; }
// calendar (field-gcal-sync 2026-10-18): the per-user Field calendar sync asks for events + the calendar list, nothing
// else, and its consent never merges with the workspace connector's scopes (include_granted_scopes=false).
export const CALENDAR_SCOPES = ['https://www.googleapis.com/auth/calendar.events', 'https://www.googleapis.com/auth/calendar.calendarlist.readonly'];
// gphotos (photo-inbox 2026-10-23): the per-user Google Photos Picker consent, its one read-only scope only, also kept
// apart from the workspace connector (include_granted_scopes=false).
export const PHOTOS_PICKER_SCOPES = ['https://www.googleapis.com/auth/photospicker.mediaitems.readonly'];
export function authUrl({ workspaceId, userId, gmail = false, next = null, calendar = false, projectId = null, gphotos = false }) {
  const u = new URL(AUTH);
  u.searchParams.set('client_id', config.google.clientId);
  u.searchParams.set('redirect_uri', redirectUri());
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', (gphotos ? PHOTOS_PICKER_SCOPES : calendar ? CALENDAR_SCOPES : scopesFor({ gmail })).join(' '));
  u.searchParams.set('access_type', 'offline');
  u.searchParams.set('prompt', 'consent');
  u.searchParams.set('include_granted_scopes', calendar || gphotos ? 'false' : 'true');
  u.searchParams.set('state', signState({ wid: workspaceId, uid: userId, ...(next ? { n: next } : {}), ...(calendar ? { cal: 1, pid: Number(projectId) || null } : {}), ...(gphotos ? { gp: 1, pid: Number(projectId) || null } : {}) }));
  return u.toString();
}

async function tokenRequest(params, http = fetch) {
  const res = await http(TOKEN, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: config.google.clientId, client_secret: config.google.clientSecret, ...params }).toString() });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(`Google token ${res.status}: ${json.error_description || json.error || 'error'}`), { statusCode: res.status, googleError: json.error || '' });
  return json;
}

// A refresh token the user revoked, or that expired, answers 400 invalid_grant. The Field calendar sync pauses on it.
export const refreshAccessToken = (refreshToken, { http } = {}) => tokenRequest({ refresh_token: refreshToken, grant_type: 'refresh_token' }, http);

export async function exchangeCode(code, { http } = {}) {
  return tokenRequest({ code, grant_type: 'authorization_code', redirect_uri: redirectUri() }, http);
}

// Per-project Google targets (merged 10/02): the OAuth token stays per workspace (connectors.config, sealed);
// the GA4 property + Search Console site live per project in google_project_targets (migration 043; main's
// 037 JSON targets map is copied into it by 045). A project without its own pick gets none, never another
// project's property. Accepts getConnector(ws, projectId) or getConnector(ws, { projectId }); with neither,
// the request/job context's project applies, then the workspace's first project.
function pickProjectId(opts) {
  const v = opts && typeof opts === 'object' ? opts.projectId : opts;
  return v ?? currentContext().projectId ?? null;
}

export async function getConnector(workspaceId, opts) {
  const row = await one('SELECT config, status, updated_at FROM connectors WHERE workspace_id = ? AND kind = "google"', [workspaceId]);
  if (!row) return null;
  const cfg = unseal(row.config, `${workspaceId}:google`, { allowLegacy: true });
  const project = await ownedProject(workspaceId, pickProjectId(opts));
  if (project) {
    const target = await one('SELECT property_id, site_url FROM google_project_targets WHERE workspace_id=? AND project_id=?', [workspaceId, project.id]);
    cfg.propertyId = target?.property_id || null;
    cfg.siteUrl = target?.site_url || null;
    cfg.projectId = project.id;
  }
  delete cfg.targets;
  return { ...cfg, status: row.status, updatedAt: row.updated_at };
}

export async function saveConnector(workspaceId, cfg, status = 'connected') {
  await q('INSERT INTO connectors (workspace_id, kind, config, status) VALUES (?, "google", ?, ?) ON DUPLICATE KEY UPDATE config = VALUES(config), status = VALUES(status)', [workspaceId, JSON.stringify(seal(cfg, `${workspaceId}:google`)), status]);
}

export async function disconnect(workspaceId) {
  await q('DELETE FROM connectors WHERE workspace_id = ? AND kind = "google"', [workspaceId]);
  await q('DELETE FROM google_project_targets WHERE workspace_id=?', [workspaceId]);
}

// Returns a valid access token, refreshing (and persisting) when expired.
export async function accessToken(workspaceId, { http } = {}) {
  const c = await getConnector(workspaceId);
  if (!c || !c.refresh_token) return null;
  if (c.access_token && c.expires_at && Date.now() < c.expires_at - 60000) return c.access_token;
  const t = await tokenRequest({ refresh_token: c.refresh_token, grant_type: 'refresh_token' }, http);
  const next = { ...c, access_token: t.access_token, expires_at: Date.now() + Number(t.expires_in || 3600) * 1000 };
  delete next.status; delete next.updatedAt;
  if (next.projectId) { delete next.projectId; delete next.propertyId; delete next.siteUrl; } // per-project overlay, not connector state
  await saveConnector(workspaceId, next);
  return t.access_token;
}

async function gapi(workspaceId, url, { method = 'GET', body, http = fetch } = {}) {
  const token = await accessToken(workspaceId, { http });
  if (!token) throw Object.assign(new Error('Google is not connected for this workspace.'), { code: 'needs_connect' });
  const res = await http(url, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(`Google API ${res.status}: ${json.error?.message || 'error'}`), { statusCode: res.status });
  return json;
}

// Creates a Google Doc and applies its content in one atomic Docs batch update.
export async function createDocument(workspaceId, { title, text, requests = [], http } = {}) {
  const doc = await gapi(workspaceId, 'https://docs.googleapis.com/v1/documents', { method: 'POST', body: { title: String(title || 'Document').slice(0, 300) }, http });
  if (!doc.documentId) throw new Error('Google created no document ID.');
  try {
    if (String(text || '').length) await gapi(workspaceId, `https://docs.googleapis.com/v1/documents/${encodeURIComponent(doc.documentId)}:batchUpdate`, {
      method: 'POST', body: { requests: [{ insertText: { location: { index: 1 }, text: String(text) } }, ...requests] }, http,
    });
  } catch (error) {
    error.documentId = doc.documentId;
    throw error;
  }
  return { id: doc.documentId, url: `https://docs.google.com/document/d/${encodeURIComponent(doc.documentId)}/edit` };
}

// After consent: store the tokens and discover GA4 properties + GSC sites.
export async function completeConnect(workspaceId, tokens, { http = fetch } = {}) {
  const base = { refresh_token: tokens.refresh_token, access_token: tokens.access_token, expires_at: Date.now() + Number(tokens.expires_in || 3600) * 1000, scope: tokens.scope };
  await saveConnector(workspaceId, base);
  const props = [];
  const sites = [];
  try {
    const a = await gapi(workspaceId, 'https://analyticsadmin.googleapis.com/v1beta/accountSummaries?pageSize=200', { http });
    for (const acc of a.accountSummaries || []) for (const p of acc.propertySummaries || []) props.push({ id: String(p.property || '').replace('properties/', ''), name: p.displayName, account: acc.displayName });
  } catch (e) { base.propertiesError = e.message; }
  try {
    const s = await gapi(workspaceId, 'https://www.googleapis.com/webmasters/v3/sites', { http });
    for (const st of s.siteEntry || []) sites.push({ url: st.siteUrl, permission: st.permissionLevel });
  } catch (e) { base.sitesError = e.message; }
  const cfg = { ...base, properties: props, sites };
  await saveConnector(workspaceId, cfg);
  return cfg;
}

export async function selectTargets(workspaceId, { propertyId, siteUrl, projectId } = {}) {
  projectId = pickProjectId({ projectId });
  const c = await getConnector(workspaceId, { projectId });
  if (!c) return null;
  const project = await ownedProject(workspaceId, projectId);
  if (propertyId && !/^\d+$/.test(propertyId)) throw Object.assign(new Error('Invalid GA4 property'), { statusCode: 400 });
  if (propertyId && c.properties?.length && !c.properties.some(p => String(p.id) === String(propertyId))) throw Object.assign(new Error('Property is not available to this connection'), { statusCode: 400 });
  if (siteUrl && c.sites?.length && !c.sites.some(s => s.url === siteUrl)) throw Object.assign(new Error('Site is not available to this connection'), { statusCode: 400 });
  const next = { ...c, propertyId: propertyId || c.propertyId || null, siteUrl: siteUrl || c.siteUrl || null };
  if (project) {
    await q('INSERT INTO google_project_targets (workspace_id,project_id,property_id,site_url) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE property_id=VALUES(property_id),site_url=VALUES(site_url)', [workspaceId, project.id, next.propertyId, next.siteUrl]);
    return next;
  }
  if (config.isProd()) throw Object.assign(new Error('Create a project before choosing properties'), { statusCode: 400 });
  delete next.status; delete next.updatedAt; delete next.projectId;
  await saveConnector(workspaceId, next);
  return next;
}

// GA4 Data API runReport. body: { dateRanges, dimensions, metrics, dimensionFilter, limit, orderBys }
export async function ga4RunReport(workspaceId, body, { http, projectId } = {}) {
  const c = await getConnector(workspaceId, projectId);
  if (!c?.propertyId) throw Object.assign(new Error('Pick a GA4 property on Traffic -> Get Started.'), { code: 'needs_property' });
  // The Data API rejects unknown fields: rangeFor() also carries `days` (for labels), so send startDate/endDate only.
  const payload = Array.isArray(body?.dateRanges) ? { ...body, dateRanges: body.dateRanges.map(ga4DateRange) } : body;
  const json = await gapi(workspaceId, `https://analyticsdata.googleapis.com/v1beta/properties/${encodeURIComponent(c.propertyId)}:runReport`, { method: 'POST', body: payload, http });
  const dims = (json.dimensionHeaders || []).map((h) => h.name);
  const mets = (json.metricHeaders || []).map((h) => h.name);
  const rows = (json.rows || []).map((r) => {
    const o = {};
    dims.forEach((d, i) => { o[d] = r.dimensionValues?.[i]?.value; });
    mets.forEach((m, i) => { o[m] = Number(r.metricValues?.[i]?.value ?? 0); });
    return o;
  });
  return { rows, rowCount: json.rowCount ?? rows.length, propertyId: c.propertyId };
}

// Same request as ga4RunReport, for reports that need data quality flags. A metric the API left out is null (not 0), and the
// sampling and data-loss markers come back so a caller can refuse to judge partial data. ga4RunReport is unchanged.
export async function ga4RunReportRaw(workspaceId, body, { http, projectId } = {}) {
  const c = await getConnector(workspaceId, projectId);
  if (!c?.propertyId) throw Object.assign(new Error('Pick a GA4 property on Traffic -> Get Started.'), { code: 'needs_property' });
  const payload = Array.isArray(body?.dateRanges) ? { ...body, dateRanges: body.dateRanges.map(ga4DateRange) } : body;
  const json = await gapi(workspaceId, `https://analyticsdata.googleapis.com/v1beta/properties/${encodeURIComponent(c.propertyId)}:runReport`, { method: 'POST', body: payload, http });
  const dims = (json.dimensionHeaders || []).map((h) => h.name);
  const mets = (json.metricHeaders || []).map((h) => h.name);
  const rows = (json.rows || []).map((r) => {
    const o = {};
    dims.forEach((d, i) => { o[d] = r.dimensionValues?.[i]?.value ?? null; });
    mets.forEach((m, i) => { const v = r.metricValues?.[i]?.value; o[m] = v == null || v === '' || Number.isNaN(Number(v)) ? null : Number(v); });
    return o;
  });
  const md = json.metadata || {};
  return {
    rows,
    rowCount: json.rowCount ?? rows.length,
    propertyId: c.propertyId,
    subjectToThresholding: md.subjectToThresholding === true,
    limited: { sampled: Array.isArray(md.samplingMetadatas) && md.samplingMetadatas.length > 0, dataLoss: md.dataLossFromOtherRow === true },
  };
}

// GA4 Admin API read (dataStreams, enhancedMeasurementSettings, keyEvents). analytics.readonly, the scope the connector
// already has, covers list and get. pathAndQuery is relative to /v1beta/, e.g. "properties/123/keyEvents?pageSize=200".
export async function ga4AdminGet(workspaceId, pathAndQuery, { http } = {}) {
  if (typeof pathAndQuery !== 'string' || !/^properties\/\d+\//.test(pathAndQuery)) throw Object.assign(new Error('Invalid GA4 admin path'), { statusCode: 400 });
  return gapi(workspaceId, `https://analyticsadmin.googleapis.com/v1beta/${pathAndQuery}`, { http });
}

// Search Console searchanalytics.query. body: { startDate, endDate, dimensions, rowLimit, dimensionFilterGroups }
export async function gscQuery(workspaceId, body, { http, projectId } = {}) {
  const c = await getConnector(workspaceId, projectId);
  if (!c?.siteUrl) throw Object.assign(new Error('Pick a Search Console property on Traffic -> Get Started.'), { code: 'needs_site' });
  const json = await gapi(workspaceId, `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(c.siteUrl)}/searchAnalytics/query`, { method: 'POST', body, http });
  const dims = body.dimensions || [];
  const rows = (json.rows || []).map((r) => { const o = { clicks: r.clicks, impressions: r.impressions, ctr: r.ctr, position: r.position }; dims.forEach((d, i) => { o[d] = r.keys?.[i]; }); return o; });
  return { rows, siteUrl: c.siteUrl };
}

// Search Console URL Inspection (read only): index status, last crawl, canonicals and mobile usability for one URL on a
// verified property. siteUrl is the property the caller already checked; the same webmasters.readonly grant covers it.
export async function inspectUrl(workspaceId, { siteUrl, inspectionUrl, languageCode = 'en-US', http } = {}) {
  if (!siteUrl || !inspectionUrl) throw Object.assign(new Error('siteUrl and inspectionUrl are required'), { statusCode: 400 });
  const json = await gapi(workspaceId, 'https://searchconsole.googleapis.com/v1/urlInspection/index:inspect', { method: 'POST', body: { inspectionUrl, siteUrl, languageCode }, http });
  return json.inspectionResult || {};
}

// One call for tool handlers: { configured, connected, ga4: bool, gsc: bool, needs }
export async function state(workspaceId, projectId) {
  const configured = isConfigured();
  const c = configured ? await getConnector(workspaceId, projectId) : null;
  const connected = !!c?.refresh_token;
  const publicConnector = c ? { propertyId: c.propertyId, siteUrl: c.siteUrl, properties: c.properties, sites: c.sites, propertiesError: c.propertiesError, sitesError: c.sitesError, updatedAt: c.updatedAt, status: c.status } : null;
  const s = { configured, connected, ga4: connected && !!c?.propertyId, gsc: connected && !!c?.siteUrl, connector: publicConnector };
  s.needs = !configured ? needsEnv() : !connected ? needsConnect() : !c.propertyId ? { what: 'a GA4 property selection', envVar: '', how: 'Traffic -> Get Started -> pick the GA4 property for this project.' } : null;
  return s;
}

// Date helpers for GA4 ranges from the header "date" input (7d/30d/90d/12m).
// GA4 DateRange fields: startDate, endDate, name. Anything else (our `days`) is a 400.
export function ga4DateRange(r) {
  const out = { startDate: r?.startDate, endDate: r?.endDate };
  if (r?.name) out.name = r.name;
  return out;
}

export function rangeFor(date = '30d') {
  const days = { '7d': 7, '30d': 30, '90d': 90, '12m': 365 }[date] || 30;
  return { startDate: `${days}daysAgo`, endDate: 'yesterday', days };
}
