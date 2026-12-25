// Pure rules for CRM dashboards and widgets (GHL parity W7.1). No database, no clock, no network: the unit tests load this
// file on its own. src/crm/dashboards.js and src/crm/custom-widgets.js use it.
//   - widget filter groups (AND/OR) compiled to SQL from a whitelist of columns and operators, values always bound (GHL-013)
//   - tokens in conditions and embed URLs: {{user.name}}, {{location.name}}, {{custom.key}} (D-A1-081, D-A1-093)
//   - settings per widget and per dashboard: chart, theme, trend direction, size, timezone, quick filters
//   - elements: sticky note, title, text box, image, embed (F-129, D-A1-093, D-A1-094)
//   - dashboard permission levels by role (GHL-020, D-A1-099)
//   - trend badge, chart data, time zone windows, CSV of a widget (D-A1-078, D-A1-097, D-A1-099)
import { formulaSafe } from '../util/csv.js';

export class RuleError extends Error { constructor(statusCode, message) { super(message); this.statusCode = statusCode; this.crm = true; } }
const fail = (status, message) => { throw new RuleError(status, message); };

// ---------- vocab ----------
export const THEMES = ['default', 'blue', 'green', 'amber', 'rose', 'slate'];
export const CHARTS = ['default', 'table', 'bar', 'donut'];
export const TREND_GOOD = ['none', 'up', 'down'];
export const ELEMENT_KINDS = ['sticky', 'title', 'text', 'image', 'embed'];
export const STICKY_COLORS = ['yellow', 'blue', 'green', 'pink'];
export const LEVELS = ['none', 'view', 'edit', 'full'];
export const LEVEL_RANK = { none: 0, view: 1, edit: 2, full: 3 };
export const PERM_ROLES = ['admin', 'member', 'viewer']; // the owner is always full; roles are users.role
export const MAX_DASHBOARDS = 20;
export const MAX_ELEMENTS = 60;
export const MAX_WIDGETS_PER_DASHBOARD = 40;
export const MAX_CONDITIONS = 12;
export const MAX_DEPTH = 2; // the root group and one nested group
export const SIZES = [1, 2, 3]; // columns spanned on the 3-column grid; rows 1-3
export const EXPORT_ROW_CAP = 5000;

export const levelAtLeast = (level, need) => (LEVEL_RANK[level] ?? 0) >= (LEVEL_RANK[need] ?? 99);
const text = (v, max) => String(v ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max);

// ---------- dashboard permissions (GHL-020, D-A1-099) ----------
// perms: [{ role, level, can_export }]. The owner and admins are always full with export. Everyone else gets the row for
// their role; with no row a member and a viewer can view (the dashboards were open to the whole workspace before this).
export function effectiveAccess({ role, isCreator = false, perms = [] }) {
  if (role === 'owner' || role === 'admin') return { level: 'full', canExport: true };
  if (isCreator) return { level: 'full', canExport: true };
  const row = perms.find((p) => p.role === role);
  if (!row) return { level: 'view', canExport: false };
  const level = LEVELS.includes(row.level) ? row.level : 'none';
  return { level, canExport: level !== 'none' && Number(row.can_export) === 1 };
}
export function normalizePerms(input) {
  const out = [];
  for (const role of PERM_ROLES) {
    const level = String(input?.[`level_${role}`] ?? input?.[role]?.level ?? '');
    if (!level) continue;
    if (!LEVELS.includes(level)) fail(400, 'Choose none, view, edit or full');
    const exp = input?.[`export_${role}`] ?? input?.[role]?.can_export;
    out.push({ role, level, can_export: level !== 'none' && (exp === true || exp === 1 || exp === '1' || exp === 'on' || exp === 'true') ? 1 : 0 });
  }
  return out;
}

// ---------- tokens (D-A1-081) ----------
const TOKEN = /\{\{\s*([a-z_]{1,16})\.([a-z0-9_-]{1,40})\s*\}\}/gi;
export const TOKEN_HELP = ['{{user.id}}', '{{user.name}}', '{{user.email}}', '{{location.name}}', '{{custom.<key>}}'];
// ctx: { user: { id, name, email }, location: { name }, custom: { key: value } }
export function tokenValue(ctx, group, key) {
  const g = String(group).toLowerCase(); const k = String(key).toLowerCase();
  if (g === 'user' && ['id', 'name', 'email'].includes(k)) return String(ctx?.user?.[k] ?? '');
  if (g === 'location' && k === 'name') return String(ctx?.location?.name ?? '');
  if (g === 'custom') return String(ctx?.custom?.[k] ?? '');
  return '';
}
export const hasTokens = (s) => { TOKEN.lastIndex = 0; const r = TOKEN.test(String(s ?? '')); TOKEN.lastIndex = 0; return r; };
export function substituteTokens(s, ctx, encode = (v) => v) {
  return String(s ?? '').replace(TOKEN, (_m, g, k) => encode(tokenValue(ctx, g, k)));
}

// ---------- filters (GHL-013, D-A1-081, D-A1-083) ----------
const SOURCE_TABLE = { contacts: 'crm_contacts', opportunities: 'crm_opportunities', object: 'crm_object_records' };
// column -> { type, sql? }. Only these names ever reach SQL; a custom field is 'cf:<field_key>' and is checked against the
// project's own field list before it is accepted.
export const FILTER_COLUMNS = {
  contacts: { name: 'text', email: 'text', phone: 'text', company: 'text', source: 'text', created_at: 'date', utm_source: 'utm', utm_medium: 'utm', utm_campaign: 'utm' },
  opportunities: { title: 'text', status: 'enum', amount: 'money', created_at: 'date', assignee_id: 'user' },
  object: { name: 'text', created_at: 'date' },
};
const OPS_BY_TYPE = {
  text: ['eq', 'neq', 'contains', 'starts', 'empty', 'notempty'],
  utm: ['eq', 'neq', 'contains', 'starts', 'empty', 'notempty'],
  number: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'empty', 'notempty'],
  money: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte'],
  date: ['eq', 'gt', 'gte', 'lt', 'lte'],
  enum: ['eq', 'neq'],
  user: ['eq', 'neq'],
};
export const OP_LABEL = { eq: 'is', neq: 'is not', contains: 'contains', starts: 'starts with', empty: 'is empty', notempty: 'is not empty', gt: 'is more than', gte: 'is at least', lt: 'is less than', lte: 'is at most' };
const NO_VALUE = new Set(['empty', 'notempty']);
const OPP_STATUS = ['open', 'won', 'lost', 'abandoned'];
const CF_TYPE = (t) => (['number', 'currency'].includes(t) ? 'number' : t === 'date' ? 'date' : 'text');

export const filterSourceKind = (source) => (source === 'contacts' ? 'contacts' : source === 'opportunities' ? 'opportunities' : 'object');
// Column list for the filter builder: [{ key, label, type, ops }]. `fields` are the source's custom fields.
export function filterColumns(source, fields = []) {
  const kind = filterSourceKind(source);
  const base = Object.entries(FILTER_COLUMNS[kind]).map(([key, type]) => ({ key, label: key.replace(/_/g, ' ').replace('assignee id', 'owner'), type, ops: OPS_BY_TYPE[type] }));
  const cf = fields.map((f) => { const type = CF_TYPE(f.field_type); return { key: `cf:${f.field_key}`, label: f.label, type, ops: OPS_BY_TYPE[type] }; });
  return [...base, ...cf];
}

// input: { op: 'and'|'or', items: [{ col, op, value } | { op, items }] } (or a JSON string). Returns the cleaned group or null.
export function normalizeFilter(input, { source, fields = [] } = {}) {
  let v = input;
  if (typeof v === 'string') { if (!v.trim()) return null; try { v = JSON.parse(v); } catch { fail(400, 'The filter is not valid'); } }
  if (v == null || (typeof v === 'object' && !Array.isArray(v) && !v.items?.length)) return null;
  const cols = new Map(filterColumns(source, fields).map((c) => [c.key, c]));
  let count = 0;
  const walk = (g, depth) => {
    if (!g || typeof g !== 'object' || !Array.isArray(g.items)) fail(400, 'The filter is not valid');
    if (depth > MAX_DEPTH) fail(400, `Filters can nest ${MAX_DEPTH - 1} group deep`);
    const op = String(g.op || 'and').toLowerCase() === 'or' ? 'or' : 'and';
    const items = [];
    for (const it of g.items) {
      if (it && Array.isArray(it.items)) { const sub = walk(it, depth + 1); if (sub.items.length) items.push(sub); continue; }
      const c = cols.get(String(it?.col ?? ''));
      if (!c) fail(400, `Unknown filter field: ${text(it?.col, 40)}`);
      const o = String(it.op ?? '');
      if (!c.ops.includes(o)) fail(400, `"${OP_LABEL[o] || text(o, 12)}" does not work on ${c.label}`);
      let value = NO_VALUE.has(o) ? '' : text(it.value, 200);
      if (!NO_VALUE.has(o)) {
        if (value === '') fail(400, `Enter a value for ${c.label}`);
        if (!hasTokens(value)) {
          if (c.type === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(value)) fail(400, `${c.label} needs a date like 2026-01-31`);
          if ((c.type === 'number' || c.type === 'money') && !Number.isFinite(Number(value))) fail(400, `${c.label} needs a number`);
          if (c.type === 'enum' && !OPP_STATUS.includes(value)) fail(400, 'Choose open, won, lost or abandoned');
          if (c.type === 'user' && !/^\d{1,12}$/.test(value)) fail(400, 'Choose a person');
        }
      }
      if (++count > MAX_CONDITIONS) fail(400, `Use up to ${MAX_CONDITIONS} conditions`);
      items.push({ col: c.key, op: o, value });
    }
    return { op, items };
  };
  const out = walk(v, 1);
  return out.items.length ? out : null;
}

const likeEscape = (s) => s.replace(/[\\%_]/g, (m) => `\\${m}`);
// Compiles a cleaned group to { sql: ' AND (...)', args } on the source's table (columns are table-qualified). `ids` maps a
// custom field_key to its id. Values are bound parameters; tokens are replaced first. Throws when the filter is stale.
export function compileFilter(group, { source, ids = new Map(), tokens = {} } = {}) {
  if (!group || !group.items?.length) return { sql: '', args: [] };
  const kind = filterSourceKind(source);
  const T = SOURCE_TABLE[kind];
  const args = [];
  const cond = (it) => {
    const raw = substituteTokens(it.value, tokens);
    const val = text(raw, 200);
    if (it.col.startsWith('cf:')) {
      const id = ids.get(it.col.slice(3));
      if (!id) fail(409, 'A field used in this filter was removed. Edit the widget.');
      const sub = `EXISTS (SELECT 1 FROM crm_custom_field_values fv WHERE fv.field_id=? AND fv.record_id=${T}.id AND fv.workspace_id=${T}.workspace_id AND `;
      if (it.op === 'empty') { args.push(Number(id)); return `NOT EXISTS (SELECT 1 FROM crm_custom_field_values fv WHERE fv.field_id=? AND fv.record_id=${T}.id AND fv.workspace_id=${T}.workspace_id AND fv.value_text<>'')`; }
      if (it.op === 'notempty') { args.push(Number(id)); return `${sub}fv.value_text<>'')`; }
      args.push(Number(id));
      if (['gt', 'gte', 'lt', 'lte'].includes(it.op)) {
        const n = Number(val); if (!Number.isFinite(n)) fail(400, 'A number is needed');
        args.push(n);
        const cmp = { gt: '>', gte: '>=', lt: '<', lte: '<=' }[it.op];
        return `${sub}fv.value_text REGEXP '^-?[0-9]+([.][0-9]+)?$' AND CAST(fv.value_text AS DECIMAL(20,4)) ${cmp} ?)`;
      }
      if (it.op === 'contains') { args.push(`%${likeEscape(val)}%`); return `${sub}fv.value_text LIKE ?)`; }
      if (it.op === 'starts') { args.push(`${likeEscape(val)}%`); return `${sub}fv.value_text LIKE ?)`; }
      if (it.op === 'neq') { args.push(val); return `NOT EXISTS (SELECT 1 FROM crm_custom_field_values fv WHERE fv.field_id=? AND fv.record_id=${T}.id AND fv.workspace_id=${T}.workspace_id AND fv.value_text=?)`; }
      args.push(val); return `${sub}fv.value_text=?)`;
    }
    const type = FILTER_COLUMNS[kind][it.col];
    if (!type) fail(400, 'Unknown filter field');
    if (type === 'utm') {
      const c = `us.${it.col}`; // utm_source | utm_medium | utm_campaign: whitelisted above
      const sub = `EXISTS (SELECT 1 FROM crm_submissions us WHERE us.contact_id=${T}.id AND us.workspace_id=${T}.workspace_id AND `;
      if (it.op === 'empty') return `NOT EXISTS (SELECT 1 FROM crm_submissions us WHERE us.contact_id=${T}.id AND us.workspace_id=${T}.workspace_id AND ${c}<>'')`;
      if (it.op === 'notempty') return `${sub}${c}<>'')`;
      if (it.op === 'neq') { args.push(val); return `NOT EXISTS (SELECT 1 FROM crm_submissions us WHERE us.contact_id=${T}.id AND us.workspace_id=${T}.workspace_id AND ${c}=?)`; }
      if (it.op === 'contains') { args.push(`%${likeEscape(val)}%`); return `${sub}${c} LIKE ?)`; }
      if (it.op === 'starts') { args.push(`${likeEscape(val)}%`); return `${sub}${c} LIKE ?)`; }
      args.push(val); return `${sub}${c}=?)`;
    }
    const colSql = it.col === 'amount' ? `${T}.amount_cents` : it.col === 'created_at' ? `DATE(${T}.created_at)` : `${T}.${it.col}`;
    if (it.op === 'empty') return `(${colSql} IS NULL OR ${colSql}='')`;
    if (it.op === 'notempty') return `(${colSql} IS NOT NULL AND ${colSql}<>'')`;
    if (type === 'money') { const n = Number(val); if (!Number.isFinite(n)) fail(400, 'A number is needed'); args.push(Math.round(n * 100)); return `${colSql} ${({ eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' })[it.op]} ?`; }
    if (type === 'date') { if (!/^\d{4}-\d{2}-\d{2}$/.test(val)) fail(400, 'A date like 2026-01-31 is needed'); args.push(val); return `${colSql} ${({ eq: '=', gt: '>', gte: '>=', lt: '<', lte: '<=' })[it.op]} ?`; }
    if (type === 'user') { if (!/^\d{1,12}$/.test(val)) fail(400, 'Choose a person'); args.push(Number(val)); return it.op === 'neq' ? `(${colSql} IS NULL OR ${colSql}<>?)` : `${colSql}=?`; }
    if (type === 'enum') { args.push(val); return it.op === 'neq' ? `${colSql}<>?` : `${colSql}=?`; }
    if (it.op === 'contains') { args.push(`%${likeEscape(val)}%`); return `${colSql} LIKE ?`; }
    if (it.op === 'starts') { args.push(`${likeEscape(val)}%`); return `${colSql} LIKE ?`; }
    args.push(val);
    return it.op === 'neq' ? `(${colSql} IS NULL OR ${colSql}<>?)` : `${colSql}=?`;
  };
  const group2 = (g) => `(${g.items.map((it) => (it.items ? group2(it) : cond(it))).join(g.op === 'or' ? ' OR ' : ' AND ')})`;
  return { sql: ` AND ${group2(group)}`, args };
}
export const filterCount = (g) => (!g ? 0 : g.items.reduce((t, it) => t + (it.items ? filterCount(it) : 1), 0));

// ---------- UTM grouping for metric widgets (D-A1-083) ----------
export const UTM_GROUPS = ['utm_source', 'utm_medium', 'utm_campaign'];

// ---------- URLs: embed and image (D-A1-093, D-A1-094) ----------
const URL_MAX = 2000;
const BAD_HOST = /^(localhost|.*\.local|.*\.internal|.*\.localhost)$/i;
const isIp = (h) => /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':') || /^\[/.test(h);
// A plain https URL: no credentials, a real public-looking host, no javascript:/data:/http:. Returns the cleaned URL string.
export function httpsUrl(raw, label = 'The address') {
  const s = String(raw ?? '').trim();
  if (!s) fail(400, `${label} is needed`);
  if (s.length > URL_MAX) fail(400, `${label} is too long`);
  if (/[\u0000-\u001f\s]/.test(s)) fail(400, `${label} cannot hold spaces or control characters`);
  let u;
  try { u = new URL(s); } catch { fail(400, `${label} is not a web address`); }
  if (u.protocol !== 'https:') fail(400, `${label} must start with https://`);
  if (u.username || u.password) fail(400, `${label} cannot hold a login`);
  const h = u.hostname.toLowerCase();
  if (!h.includes('.') || BAD_HOST.test(h) || isIp(h)) fail(400, `${label} must be a public website`);
  return u.toString();
}
// The template may hold tokens only after the ? or # (never in the scheme, host or path): so a token can never change
// where the frame points, only what it is told.
export function normalizeEmbedTemplate(raw) {
  const s = String(raw ?? '').trim();
  const cut = s.search(/[?#]/);
  const head = cut < 0 ? s : s.slice(0, cut);
  if (hasTokens(head)) fail(400, 'Tokens can only be used in the part after ? in the address');
  const probe = substituteTokens(s, {}, () => 'x'); // validates the shape with neutral values
  httpsUrl(probe, 'The embed address');
  return s.slice(0, URL_MAX);
}
// The final src for one viewer: every token value is URL-encoded, then the whole is checked again.
export function embedSrc(template, tokens) {
  const out = substituteTokens(template, tokens, (v) => encodeURIComponent(v));
  return httpsUrl(out, 'The embed address');
}
// Iframes are sandboxed without allow-same-origin: the page inside runs, but as a unique origin it cannot read this site.
export const EMBED_SANDBOX = 'allow-scripts allow-forms allow-popups';

// ---------- elements ----------
export function normalizeElement(kind, input) {
  const k = String(kind ?? '');
  if (!ELEMENT_KINDS.includes(k)) fail(400, 'Choose a sticky note, title, text box, image or embed');
  if (k === 'sticky') {
    const body = text(input.text, 2000); if (!body) fail(400, 'Write the note');
    return { text: body, color: STICKY_COLORS.includes(input.color) ? input.color : 'yellow' };
  }
  if (k === 'title') { const body = text(input.text, 120); if (!body) fail(400, 'Write the title'); return { text: body, size: input.size === 'small' ? 'small' : 'large' }; }
  if (k === 'text') { const body = text(input.text, 5000); if (!body) fail(400, 'Write the text'); return { text: body }; }
  if (k === 'image') return { url: httpsUrl(input.url, 'The image address'), alt: text(input.alt, 160) };
  const h = Number(input.height); // embed
  return { url: normalizeEmbedTemplate(input.url), title: text(input.title, 120) || 'Embedded page', height: Number.isFinite(h) ? Math.min(1200, Math.max(200, Math.round(h))) : 400 };
}
export const ELEMENT_LABEL = { sticky: 'Sticky note', title: 'Title', text: 'Text box', image: 'Image', embed: 'Embedded page' };
export const elementKey = (id) => `el_${Number(id)}`;
export const elementIdOfKey = (k) => { const m = /^el_([1-9]\d{0,17})$/.exec(String(k ?? '')); return m ? Number(m[1]) : null; };

// ---------- settings ----------
// Time zones: a name Intl knows, or '' for the account default (UTC).
export function validTimezone(tz) {
  const s = String(tz ?? '').trim();
  if (!s) return '';
  if (s.length > 64 || !/^[A-Za-z0-9_+\-/]+$/.test(s)) fail(400, 'Choose a time zone from the list');
  try { new Intl.DateTimeFormat('en-US', { timeZone: s }); } catch { fail(400, 'Choose a time zone from the list'); }
  return s;
}
export const COMMON_TIMEZONES = ['America/New_York', 'America/Chicago', 'America/Denver', 'America/Phoenix', 'America/Los_Angeles', 'America/Anchorage', 'Pacific/Honolulu', 'America/Toronto', 'Europe/London', 'Europe/Paris', 'Europe/Berlin', 'Asia/Dubai', 'Asia/Kolkata', 'Asia/Singapore', 'Asia/Tokyo', 'Australia/Sydney', 'UTC'];

export function normalizeQuick(input) {
  const user = Number(input?.user);
  return {
    user: Number.isSafeInteger(user) && user > 0 ? user : null,
    source: text(input?.source, 80),
    mine: input?.mine === true || input?.mine === 1 || input?.mine === '1' || input?.mine === 'on',
  };
}

// Widget settings. `current` is the stored object; `input` carries only the fields being changed.
// GHL parity lane D: `charts` (column and line with CRM_DASH_FILTER_BUILDER) and `themes` (the project's custom theme keys with
// CRM_DASH_CUSTOM_THEMES) widen the lists; the defaults are the lists as before.
export function normalizeWidgetSettings(input, current = {}, { source = null, fields = [], charts = CHARTS, themes = [] } = {}) {
  const out = { ...current };
  if (input.chart !== undefined) { if (!charts.includes(input.chart)) fail(400, charts.length > CHARTS.length ? 'Choose a table, bar, donut, column or line chart' : 'Choose a table, bar or donut chart'); out.chart = input.chart; }
  if (input.theme !== undefined) { if (!THEMES.includes(input.theme) && !themes.includes(input.theme)) fail(400, 'Choose one of the listed themes'); out.theme = input.theme; }
  if (input.trend_good !== undefined) { if (!TREND_GOOD.includes(input.trend_good)) fail(400, 'Choose up, down or neither'); out.trend_good = input.trend_good; }
  if (input.w !== undefined || input.h !== undefined) {
    const w = Number(input.w ?? out.w ?? 1); const h = Number(input.h ?? out.h ?? 1);
    if (!SIZES.includes(w) || !SIZES.includes(h)) fail(400, 'Choose a size from 1 to 3');
    out.w = w; out.h = h;
  }
  if (input.filter !== undefined) {
    if (!source) fail(400, 'Filters work on widgets you built from contacts, opportunities or records');
    const f = normalizeFilter(input.filter, { source, fields });
    if (f) out.filter = f; else delete out.filter;
  }
  if (input.utm_group !== undefined) { if (input.utm_group && !UTM_GROUPS.includes(input.utm_group)) fail(400, 'Choose source, medium or campaign'); out.utm_group = input.utm_group || ''; }
  for (const k of Object.keys(out)) if (out[k] === 'default' && ['chart', 'theme'].includes(k)) delete out[k];
  return out;
}
export function normalizeDashboardSettings(input, current = {}, { themes = [] } = {}) {
  const out = { ...current };
  if (input.timezone !== undefined) { const tz = validTimezone(input.timezone); if (tz) out.timezone = tz; else delete out.timezone; }
  if (input.theme !== undefined) { if (!THEMES.includes(input.theme) && !themes.includes(input.theme)) fail(400, 'Choose one of the listed themes'); if (input.theme === 'default') delete out.theme; else out.theme = input.theme; }
  if (input.quick !== undefined) { const qk = normalizeQuick(input.quick); if (qk.user || qk.source || qk.mine) out.quick = qk; else delete out.quick; }
  if (input.range !== undefined) out.range = String(input.range || '');
  if (input.pipeline !== undefined) out.pipeline = Number(input.pipeline) > 0 ? Number(input.pipeline) : null;
  return out;
}
export const parseJson = (v, fallback = {}) => { try { const x = typeof v === 'string' ? JSON.parse(v) : v; return x && typeof x === 'object' ? x : fallback; } catch { return fallback; } };

// ---------- time zone windows (D-A1-097) ----------
function parts(ms, tz) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz || 'UTC', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const o = {}; for (const p of f.formatToParts(new Date(ms))) o[p.type] = p.value;
  return o;
}
export function tzOffsetMs(ms, tz) {
  const p = parts(ms, tz);
  return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second)) - Math.floor(ms / 1000) * 1000;
}
// The instant a wall-clock time (YYYY-MM-DD, hh:mm:ss.mmm) happens in `tz`.
export function zonedInstant(dateStr, tz, end = false) {
  const wall = Date.parse(`${dateStr}T${end ? '23:59:59.999' : '00:00:00.000'}Z`);
  if (!tz) return wall;
  let guess = wall - tzOffsetMs(wall, tz);
  guess = wall - tzOffsetMs(guess, tz); // re-check across a daylight-saving change
  return guess;
}
// Start of the viewer's day containing `now`, in `tz`.
export function dayStartMs(now, tz) {
  const p = parts(now, tz);
  return zonedInstant(`${p.year}-${p.month}-${p.day}`, tz, false);
}

// ---------- trend badge (D-A1-078) ----------
export function numericOf(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v ?? '').replace(/[$,%\s]/g, '').replace(/,/g, '');
  if (!s || s === '—' || !/^-?\d+(\.\d+)?$/.test(s)) return null;
  return Number(s);
}
// good: 'up' | 'down' | 'none'. Returns null when there is nothing to compare.
export function trendOf(current, previous, good = 'none') {
  const a = numericOf(current); const b = numericOf(previous);
  if (a == null || b == null) return null;
  const delta = a - b;
  const dir = delta > 0 ? 'up' : delta < 0 ? 'down' : 'flat';
  const pct = b === 0 ? null : Math.round((delta / Math.abs(b)) * 1000) / 10;
  const tone = good === 'none' || dir === 'flat' ? 'neutral' : dir === good ? 'good' : 'bad';
  return { dir, pct, delta: Math.round(delta * 100) / 100, tone, label: `${dir === 'up' ? 'Up' : dir === 'down' ? 'Down' : 'No change'}${pct == null || dir === 'flat' ? '' : ` ${Math.abs(pct)}%`} from the period before` };
}
// kpis: [{label, value}], prev: same list for the period before. Adds .trend to a KPI that has a comparable partner.
export function withTrends(kpis, prev, good) {
  const by = new Map((prev || []).map((k) => [k.label, k.value]));
  return kpis.map((k) => { const t = by.has(k.label) && !k.noTrend ? trendOf(k.value, by.get(k.label), good) : null; return t ? { ...k, trend: t } : k; });
}
export function previousWindow(win) {
  const span = (win.to ? win.to.getTime() : Date.now()) - win.from.getTime();
  return { ...win, from: new Date(win.from.getTime() - span), to: new Date(win.from.getTime() - 1), custom: true };
}

// ---------- chart data (GHL-013 chart picker) ----------
// A table becomes bars or a donut by reading its first text column as the label and its first count column as the value.
export function chartData(table, type) {
  if (!table || !['bar', 'donut'].includes(type)) return null;
  const cols = table.columns || [];
  const labelCol = cols[0]?.key;
  const valueCol = cols.find((c, i) => i > 0 && (c.kind === 'int' || ['rows', 'count', 'deals', 'contacts', 'shown'].includes(c.key)))?.key;
  if (!labelCol || !valueCol) return null;
  const pts = (table.rows || []).map((r) => ({ label: String(r[labelCol] ?? ''), value: numericOf(r[valueCol]) })).filter((p) => p.value != null && p.value >= 0).slice(0, 12);
  const total = pts.reduce((t, p) => t + p.value, 0);
  if (!pts.length || !total) return null;
  const max = Math.max(...pts.map((p) => p.value));
  return { type, valueLabel: cols.find((c) => c.key === valueCol)?.label || '', total, points: pts.map((p, i) => ({ ...p, pct: Math.round((p.value / total) * 1000) / 10, bar: Math.max(2, Math.round((p.value / max) * 100)), slot: (i % 6) + 1 })) };
}
// Cumulative percentage stops for a donut: "var(--chart-1) 0 40%, var(--chart-2) 40% 100%". Numbers only.
export function donutStops(points) {
  let acc = 0; const out = [];
  for (const p of points) { const start = acc; acc = Math.min(100, acc + p.pct); out.push(`var(--chart-${p.slot}) ${start}% ${acc}%`); }
  if (acc < 100) out.push(`var(--line) ${acc}% 100%`);
  return out.join(', ');
}

// ---------- CSV of a widget (D-A1-099) ----------
const csvQuote = (v) => { const s = formulaSafe(String(v ?? '')); return `"${s.replaceAll('"', '""')}"`; };
// sections: [{ title, kpis, tables }] -> one CSV: the numbers first, then each table. Every cell is formula-safe.
export function sectionsCsv(sections) {
  const lines = [];
  for (const s of sections) {
    lines.push([csvQuote('Widget'), csvQuote(s.title)].join(','));
    if (s.kpis?.length) { lines.push([csvQuote('Measure'), csvQuote('Value'), csvQuote('Note')].join(',')); for (const k of s.kpis) lines.push([k.label, k.value, k.sub || ''].map(csvQuote).join(',')); }
    for (const t of s.tables || []) {
      lines.push(csvQuote(t.title || ''));
      lines.push((t.columns || []).map((c) => csvQuote(c.label)).join(','));
      for (const r of (t.rows || []).slice(0, EXPORT_ROW_CAP)) lines.push((t.columns || []).map((c) => csvQuote(r[c.key])).join(','));
    }
    lines.push('');
  }
  return `${lines.join('\r\n')}\r\n`;
}
