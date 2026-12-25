// Pure rules for the dashboards and reporting lane (GHL parity lane D, 2026-11-13). No database, no clock, no network: the unit
// tests load this file on its own. Every feature here sits behind its own config.crm flag (src/config.js), checked by the callers.
//   - more chart types for a widget table: column and line (GHL-013, CRM_DASH_FILTER_BUILDER)
//   - the point-and-click filter rows read back from a stored filter (GHL-013)
//   - custom themes: two checked colours (D-A1-080, CRM_DASH_CUSTOM_THEMES)
//   - formula metrics, a comparison value (D-A1-082, CRM_DASH_FORMULA_METRICS)
//   - the trend badge from recorded daily values (D-A1-078, CRM_DASH_KPI_HISTORY)
//   - stage-to-stage conversion from the stage-move log (GHL-375, CRM_STAGE_MOVE_LOG)
//   - copying a dashboard: copy names and settings that cannot travel (D-A1-098, CRM_DASH_COPY)
//   - the US state map of visitors (D-A5-056, CRM_SITE_GEO_DRILL)
import { RuleError, CHARTS, chartData, numericOf, trendOf } from './dashboard-rules.js';

const fail = (status, message) => { throw new RuleError(status, message); };
const text = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const round2 = (v) => Math.round(v * 100) / 100;
const pct1 = (num, den) => (den ? Math.round((num / den) * 1000) / 10 : null);

// ---------- charts (GHL-013) ----------
export const EXTRA_CHARTS = ['column', 'line'];
export const chartsAllowed = (on) => (on ? [...CHARTS, ...EXTRA_CHARTS] : CHARTS.slice());
// bar and donut as before; column = the bar data drawn upright; line = the same points joined, in a 100 x 40 box (numbers only).
export function chartDataX(table, type, on = true) {
  if (type === 'bar' || type === 'donut') return chartData(table, type);
  if (!on || !EXTRA_CHARTS.includes(type)) return null;
  const base = chartData(table, 'bar');
  if (!base) return null;
  if (type === 'column') return { ...base, type: 'column' };
  const max = Math.max(...base.points.map((p) => p.value));
  const n = base.points.length;
  const points = base.points.map((p, i) => ({ ...p, x: n === 1 ? 50 : round2((i * 100) / (n - 1)), y: round2(38 - (max ? (p.value / max) * 36 : 0)) }));
  return { ...base, type: 'line', points, polyline: points.map((p) => `${p.x},${p.y}`).join(' ') };
}

// ---------- filter rows (GHL-013) ----------
export const FILTER_ROWS = 6;
// The flat conditions of a stored filter group, for the point-and-click rows. `nested` = the group holds more than the rows can
// show (a nested group or more than FILTER_ROWS conditions): the page then keeps the rows read-only and points at the JSON box.
export function filterRowsOf(group, max = FILTER_ROWS) {
  if (!group || !Array.isArray(group.items)) return { op: 'and', rows: [], nested: false };
  const flat = group.items.filter((it) => it && !Array.isArray(it.items));
  return { op: group.op === 'or' ? 'or' : 'and', rows: flat.slice(0, max).map(({ col, op, value }) => ({ col, op, value: value ?? '' })), nested: flat.length !== group.items.length || flat.length > max };
}

// ---------- custom themes (D-A1-080) ----------
export const MAX_THEMES = 20;
const HEX = /^#[0-9a-f]{6}$/;
const TEXT_COLOUR = '#101828'; // the darkest text colour the dashboard draws on a widget background
export const isHex = (v) => HEX.test(String(v ?? ''));
export function hexColor(v, label) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!HEX.test(s)) fail(400, `${label} must be a colour like #1d5fd8`);
  return s;
}
// WCAG relative luminance and contrast ratio of two #rrggbb colours.
export function luminance(hex) {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
export function contrast(a, b) {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return Math.round(((x + 0.05) / (y + 0.05)) * 100) / 100;
}
export function normalizeTheme(input) {
  const name = text(input?.name, 40);
  if (!name) fail(400, 'Name the theme');
  const accent = hexColor(input?.accent, 'The accent colour');
  const soft = hexColor(input?.soft, 'The background colour');
  if (contrast(soft, TEXT_COLOUR) < 4.5) fail(400, 'The background colour is too dark for the text on it to stay readable. Pick a lighter one.');
  if (contrast(accent, soft) < 1.5) fail(400, 'The accent colour is too close to the background colour to be seen. Pick a stronger one.');
  return { name, accent, soft };
}
export const themeKey = (id) => `c${Number(id)}`;
export const themeIdOfKey = (k) => { const m = /^c([1-9]\d{0,17})$/.exec(String(k ?? '')); return m ? Number(m[1]) : null; };

// ---------- formula metrics and the comparison value (D-A1-082) ----------
export const FORMULA_VARS = ['A', 'B', 'C', 'D', 'E', 'F'];
export const FORMULA_MAX = 120;
export const FORMULA_FORMATS = ['number', 'percent', 'money'];
const PREC = { '+': 1, '-': 1, '*': 2, '/': 2, neg: 3 };
export function tokenize(src) {
  const s = String(src ?? '');
  const out = [];
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === ' ') { i++; continue; }
    if (/[0-9.]/.test(ch)) {
      const m = /^\d+(\.\d+)?|^\.\d+/.exec(s.slice(i));
      if (!m) fail(400, 'The formula has a number it cannot read');
      out.push({ t: 'num', v: Number(m[0]) }); i += m[0].length; continue;
    }
    if (/[A-Za-z]/.test(ch)) {
      if (/[A-Za-z]/.test(s[i + 1] || '')) fail(400, 'Use the letters A to F for the metrics in the formula');
      out.push({ t: 'var', v: ch.toUpperCase() }); i++; continue;
    }
    if ('+-*/'.includes(ch)) {
      const prev = out[out.length - 1];
      const unary = ch === '-' && (!prev || prev.t === 'op' || prev.t === '(');
      out.push(unary ? { t: 'op', v: 'neg' } : { t: 'op', v: ch }); i++; continue;
    }
    if (ch === '(' || ch === ')') { out.push({ t: ch }); i++; continue; }
    fail(400, 'A formula can hold the letters A to F, numbers, + - * / and brackets');
  }
  return out;
}
// Shunting-yard to reverse Polish order, with a stack-depth check so a formula like "A +" or "A B" is refused.
export function parseFormula(src, vars) {
  const s = String(src ?? '').trim();
  if (!s) fail(400, 'Write the formula, for example A / B * 100');
  if (s.length > FORMULA_MAX) fail(400, `Keep the formula under ${FORMULA_MAX} characters`);
  const out = []; const ops = []; let depth = 0;
  const emit = (tok) => {
    if (tok.t === 'op') {
      const need = tok.v === 'neg' ? 1 : 2;
      if (depth < need) fail(400, 'The formula is not complete');
      depth -= need - 1;
    } else depth++;
    out.push(tok);
  };
  for (const tok of tokenize(s)) {
    if (tok.t === 'num') emit(tok);
    else if (tok.t === 'var') { if (!vars.includes(tok.v)) fail(400, `Pick a saved metric for ${tok.v}`); emit(tok); }
    else if (tok.t === 'op') {
      while (ops.length && ops[ops.length - 1].t === 'op' && (PREC[ops[ops.length - 1].v] > PREC[tok.v] || (PREC[ops[ops.length - 1].v] === PREC[tok.v] && tok.v !== 'neg'))) emit(ops.pop());
      ops.push(tok);
    } else if (tok.t === '(') ops.push(tok);
    else {
      while (ops.length && ops[ops.length - 1].t !== '(') emit(ops.pop());
      if (!ops.length) fail(400, 'The brackets in the formula do not match');
      ops.pop();
    }
  }
  while (ops.length) { const o = ops.pop(); if (o.t === '(') fail(400, 'The brackets in the formula do not match'); emit(o); }
  if (depth !== 1) fail(400, 'The formula is not complete');
  return out;
}
// values: { A: number|null, ... }. null when a metric has no value or the formula divides by zero (shown as a dash, never 0).
export function evalFormula(rpn, values) {
  const st = [];
  for (const tok of rpn) {
    if (tok.t === 'num') st.push(tok.v);
    else if (tok.t === 'var') { const v = values[tok.v]; if (v == null || !Number.isFinite(Number(v))) return null; st.push(Number(v)); }
    else if (tok.v === 'neg') st.push(-st.pop());
    else {
      const b = st.pop(); const a = st.pop();
      if (tok.v === '/' && b === 0) return null;
      st.push(tok.v === '+' ? a + b : tok.v === '-' ? a - b : tok.v === '*' ? a * b : a / b);
    }
  }
  const r = st.pop();
  return Number.isFinite(r) ? Math.round(r * 10000) / 10000 : null;
}
export function normalizeTarget(v) {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const n = Number(String(v).replace(/[$,%\s]/g, ''));
  if (!Number.isFinite(n)) fail(400, 'The comparison value must be a number');
  if (Math.abs(n) > 1e12) fail(400, 'The comparison value is too large');
  return round2(n);
}
// metrics: the project's saved metrics [{ id, name, config }]. Returns the stored config of a formula metric.
export function normalizeFormula(input, metrics = []) {
  const formula = text(input?.formula, FORMULA_MAX + 20).toUpperCase();
  const vars = {};
  for (const v of FORMULA_VARS) {
    const raw = input?.[`var_${v}`] ?? input?.vars?.[v];
    if (raw === undefined || raw === null || raw === '') continue;
    const id = Number(raw);
    const m = metrics.find((x) => x.id === id);
    if (!m) fail(404, `The metric picked for ${v} was not found`);
    if (m.config?.kind === 'formula') fail(400, 'A formula uses saved metrics, not other formulas');
    vars[v] = id;
  }
  const rpn = parseFormula(formula, Object.keys(vars));
  const used = new Set(rpn.filter((t) => t.t === 'var').map((t) => t.v));
  if (!used.size) fail(400, 'Use at least one saved metric (A to F) in the formula');
  const format = FORMULA_FORMATS.includes(input?.show_as) ? input.show_as : 'number'; // the form field is show_as: "format" is the page's own reply-format parameter
  const target = normalizeTarget(input?.target);
  return { kind: 'formula', formula, vars: Object.fromEntries(Object.entries(vars).filter(([k]) => used.has(k))), format, ...(target == null ? {} : { target }) };
}
// How a value stands against its comparison value: the difference and the value as a share of the comparison value.
export function compareToTarget(value, target) {
  if (value == null || target == null || !Number.isFinite(Number(value)) || !Number.isFinite(Number(target))) return null;
  const v = Number(value); const t = Number(target);
  return { diff: round2(v - t), pct: t === 0 ? null : Math.round((v / t) * 1000) / 10, reached: v >= t };
}

// ---------- trend from recorded values (D-A1-078) ----------
// Widgets whose figures are true "now" (no window at both ends), so the period before cannot be computed; custom metric and
// formula widgets (cw_<id>) join them. Their badge compares with the value the same dashboard recorded on an earlier day.
export const HISTORY_KEYS = ['key_numbers', 'tasks', 'manual_actions', 'sales_efficiency'];
export const historyEligible = (key, isCustomMetric = false) => HISTORY_KEYS.includes(key) || !!isCustomMetric;
// Figures that are the viewer's own (read per login), so they are never written into a history other people compare with.
export const PER_VIEWER_LABELS = new Set(['Unread conversations']);
// [{ label, value }] of the figures that are numbers (a hidden amount, a dash or a text is not recorded).
export function historyValues(kpis) {
  const out = [];
  for (const k of kpis || []) {
    if (PER_VIEWER_LABELS.has(k.label)) continue;
    const v = numericOf(k.value);
    if (v == null || Math.abs(v) >= 1e15) continue;
    const label = text(k.label, 80);
    if (label && !out.some((o) => o.label === label)) out.push({ label, value: v });
  }
  return out;
}
// rows: [{ label, day: 'YYYY-MM-DD', value }]. For each figure, the earliest recorded day from sinceDay up to (not including)
// today is the comparison; with none, no badge. good: 'up' | 'down' | 'none'.
export function historyTrends(kpis, rows, good, { sinceDay, today }) {
  const first = new Map();
  for (const r of rows || []) {
    const day = String(r.day).slice(0, 10);
    if (day < sinceDay || day >= today) continue;
    const cur = first.get(r.label);
    if (!cur || day < cur.day) first.set(r.label, { day, value: Number(r.value) });
  }
  return (kpis || []).map((k) => {
    if (k.trend) return k;
    const f = first.get(text(k.label, 80));
    if (!f) return k;
    const t = trendOf(k.value, f.value, good);
    if (!t) return k;
    const head = t.dir === 'up' ? 'Up' : t.dir === 'down' ? 'Down' : 'No change';
    return { ...k, trend: { ...t, since: f.day, label: `${head}${t.pct == null || t.dir === 'flat' ? '' : ` ${Math.abs(t.pct)}%`} since ${f.day} (the value this dashboard recorded that day)` } };
  });
}

// ---------- stage-to-stage conversion (GHL-375) ----------
// stages: [{ id, name, position, kind, pipeline_id, pipeline }]. deals: [{ id, created (ms), stage_id }] as they are now.
// moves: [{ deal, from, to, at (ms) }] from the log. since: ms of the first logged move (null = nothing logged yet).
// A deal entered a stage at each logged move into it and, when it was created after the log started, at its creation in its
// first stage (the stage its first logged move left, or the stage it is in when it never moved). Nothing before the log is
// guessed. For each stage and the next one along the pipeline (lost stages left out): of the deals that entered the stage in
// the window, how many later entered a stage further along.
export function stageConversion({ stages = [], deals = [], moves = [], since = null, win }) {
  const inWin = (t) => t != null && t >= win.from.getTime() && (win.to == null || t <= win.to.getTime());
  const info = new Map(stages.map((s) => [Number(s.id), s]));
  const byDeal = new Map();
  for (const m of moves) { const k = Number(m.deal); if (!byDeal.has(k)) byDeal.set(k, []); byDeal.get(k).push(m); }
  const entries = new Map(); // deal -> [{ stage, at }]
  const add = (deal, stage, at) => { if (stage == null || !info.has(Number(stage))) return; if (!entries.has(deal)) entries.set(deal, []); entries.get(deal).push({ stage: Number(stage), at }); };
  for (const d of deals) {
    const list = (byDeal.get(Number(d.id)) || []).slice().sort((a, b) => a.at - b.at);
    if (since != null && d.created != null && d.created >= since) add(Number(d.id), list.length ? list[0].from : d.stage_id, d.created);
    for (const m of list) add(Number(d.id), m.to, m.at);
  }
  const pipes = new Map();
  for (const s of stages) { if (s.kind === 'lost') continue; const k = Number(s.pipeline_id); if (!pipes.has(k)) pipes.set(k, []); pipes.get(k).push(s); }
  const rows = [];
  for (const list of pipes.values()) {
    list.sort((a, b) => Number(a.position) - Number(b.position) || Number(a.id) - Number(b.id));
    for (let i = 0; i < list.length - 1; i++) {
      const s = list[i]; const next = list[i + 1];
      let entered = 0; let movedOn = 0;
      for (const ents of entries.values()) {
        const into = ents.filter((e) => e.stage === Number(s.id) && inWin(e.at)).sort((a, b) => a.at - b.at)[0];
        if (!into) continue;
        entered++;
        if (ents.some((e) => e.at > into.at && info.get(e.stage).pipeline_id === s.pipeline_id && info.get(e.stage).kind !== 'lost' && Number(info.get(e.stage).position) > Number(s.position))) movedOn++;
      }
      rows.push({ pipeline: s.pipeline || '', from: s.name, to: next.name, entered, movedOn, rate: pct1(movedOn, entered) });
    }
  }
  return rows;
}

// ---------- copying a dashboard (D-A1-098) ----------
// "Sales" -> "Sales (copy)", then "Sales (copy 2)" ... never a name already taken; 80 characters at most.
export function copyName(name, taken = []) {
  const base = text(name, 80) || 'Dashboard';
  const set = new Set(taken.map((t) => String(t)));
  for (let i = 1; i < 500; i++) {
    const suffix = i === 1 ? ' (copy)' : ` (copy ${i})`;
    const cand = `${base.slice(0, 80 - suffix.length)}${suffix}`;
    if (!set.has(cand)) return cand;
  }
  return fail(409, 'Too many copies of this dashboard');
}
const filterUsesUser = (g) => !!g && Array.isArray(g.items) && g.items.some((it) => (Array.isArray(it?.items) ? filterUsesUser(it) : it?.col === 'assignee_id'));
// Settings that name things of one project or workspace cannot travel: another project drops the pipeline; another workspace
// also drops the quick-filter person and any widget filter on a person. Returns { dash, widgets, dropped: [what] }.
export function portableSettings({ dash = {}, widgets = {} }, { sameProject, sameWorkspace }) {
  const dropped = [];
  const d = { ...dash };
  if (!sameProject && d.pipeline) { delete d.pipeline; dropped.push('the saved pipeline filter'); }
  if (!sameWorkspace && d.quick?.user) { d.quick = { ...d.quick, user: null }; dropped.push('the saved owner filter'); }
  const w = {};
  for (const [k, v] of Object.entries(widgets)) {
    const s = { ...v };
    if (!sameWorkspace && filterUsesUser(s.filter)) { delete s.filter; dropped.push('a widget filter on a person'); }
    w[k] = s;
  }
  return { dash: d, widgets: w, dropped: [...new Set(dropped)] };
}

// ---------- US state map (D-A5-056) ----------
// A tile grid of the states (12 columns x 8 rows), so the map is drawn with plain boxes: no map file, no outside service.
export const US_TILES = {
  AK: [0, 0], ME: [11, 0], VT: [10, 1], NH: [11, 1], WA: [1, 2], ID: [2, 2], MT: [3, 2], ND: [4, 2], MN: [5, 2], IL: [6, 2], WI: [7, 2], MI: [8, 2], NY: [9, 2], RI: [10, 2], MA: [11, 2],
  OR: [1, 3], NV: [2, 3], WY: [3, 3], SD: [4, 3], IA: [5, 3], IN: [6, 3], OH: [7, 3], PA: [8, 3], NJ: [9, 3], CT: [10, 3],
  CA: [1, 4], UT: [2, 4], CO: [3, 4], NE: [4, 4], MO: [5, 4], KY: [6, 4], WV: [7, 4], VA: [8, 4], MD: [9, 4], DE: [10, 4],
  AZ: [2, 5], NM: [3, 5], KS: [4, 5], AR: [5, 5], TN: [6, 5], NC: [7, 5], SC: [8, 5], DC: [9, 5],
  OK: [4, 6], LA: [5, 6], MS: [6, 6], AL: [7, 6], GA: [8, 6], HI: [0, 7], TX: [4, 7], FL: [9, 7],
};
// regions: [{ label (a state code like KY), n }]. Every tile with its count and a shade from 0 (none) to 5 (the most).
export function stateTiles(regions = []) {
  const counts = new Map();
  for (const r of regions) { const code = String(r.label || '').trim().toUpperCase(); if (US_TILES[code]) counts.set(code, (counts.get(code) || 0) + Number(r.n || 0)); }
  const max = Math.max(0, ...counts.values());
  return Object.entries(US_TILES).map(([code, [col, row]]) => {
    const n = counts.get(code) || 0;
    return { code, col: col + 1, row: row + 1, n, shade: n && max ? Math.max(1, Math.ceil((n / max) * 5)) : 0 };
  });
}
