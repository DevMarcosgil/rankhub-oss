// One neutral "document" for anything RankHub shows as a report: a stored report (src/tools/reports.js renderReport)
// or a single tool page (the view model a tool handler returned). The server-made PDF (doc-pdf.js), the XLSX and CSV
// exports, the public share page and the share snapshot all read this one shape, so they can never disagree.
//   doc = { v:1, title, subtitle, brand:{name,color,logoUrl}|null, generatedAt, period, sections:[section] }
//   section = { crumb, title, state, message, kpis:[{label,value,sub}], compare, tables:[{title,columns,rows,note}],
//               source:{name,fetchedAt,cached,cost}, computed }
// Pure: no database and no network. Prices and internal spend are removed by the caller (scrubPrices/stripInternal)
// before a view model gets here; this file only bounds the size and makes every value a plain, serialisable one.
import { plainPrices } from '../simple/prices.js';

export const CAPS = { sections: 60, tables: 12, rows: 200, cols: 14, cell: 300, bytes: 2_500_000, charts: 4, points: 60, series: 4 };

const HEX = /^#[0-9a-f]{6}$/i;

export function brandOf(workspace, plan) {
  if (!plan?.whiteLabel) return null;
  let s = workspace?.settings;
  if (typeof s === 'string') { try { s = JSON.parse(s); } catch { s = {}; } }
  s = s && typeof s === 'object' ? s : {};
  const color = HEX.test(String(s.brandColor || '')) ? String(s.brandColor) : '';
  const logoUrl = /^https:\/\//i.test(String(s.logoUrl || '')) ? String(s.logoUrl).slice(0, 500) : '';
  return { name: String(workspace?.name || '').slice(0, 120), color, logoUrl };
}

export function cleanCell(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  if (Array.isArray(v)) return v.map((x) => (x && typeof x === 'object' ? JSON.stringify(x) : String(x ?? ''))).join(', ').slice(0, CAPS.cell);
  if (typeof v === 'object') return JSON.stringify(v).slice(0, CAPS.cell);
  return String(v).slice(0, CAPS.cell);
}

const ymd = (d) => { try { return new Date(d).toISOString(); } catch { return null; } };

function tableOf(t) {
  const columns = (t.columns || []).slice(0, CAPS.cols).map((c) => ({ key: String(c.key), label: String(c.label ?? c.key).slice(0, 80), align: c.align === 'right' ? 'right' : undefined, kind: typeof c.kind === 'string' ? c.kind : undefined }));
  const all = Array.isArray(t.rows) ? t.rows : [];
  const rows = all.slice(0, CAPS.rows).map((r) => { const o = {}; for (const c of columns) o[c.key] = cleanCell(r?.[c.key]); return o; });
  return { title: String(t.title || 'Results').slice(0, 160), columns, rows, total: all.length, note: t.note ? String(t.note).slice(0, 400) : '' };
}

// A view model chart ({ type, title, labels, datasets: [{ label, data }] }) as plain, bounded series for the PDF (lane S5).
// Only 'bar' and 'line' are drawn; a time series longer than CAPS.points keeps its latest points, and the cut is
// recorded in `note` so the PDF can say so. Values that are not finite numbers become null (a gap in a line).
export function chartOf(c) {
  if (!c || !Array.isArray(c.labels) || !Array.isArray(c.datasets)) return null;
  const type = c.type === 'bar' ? 'bar' : c.type === 'line' ? 'line' : null;
  if (!type) return null;
  const n = c.labels.length;
  if (n < 2 && type === 'line') return null;
  if (!n) return null;
  const from = Math.max(0, n - CAPS.points);
  const labels = c.labels.slice(from).map((l) => String(l ?? '').slice(0, 40));
  const datasets = c.datasets.slice(0, CAPS.series).map((d) => ({
    label: String(d?.label ?? '').slice(0, 60),
    data: (Array.isArray(d?.data) ? d.data : []).slice(from, from + labels.length).map((v) => (typeof v === 'number' && Number.isFinite(v) ? v : (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null))),
  })).filter((d) => d.data.some((v) => v != null));
  if (!datasets.length) return null;
  return { type, title: String(c.title || '').slice(0, 160), labels, datasets, note: from > 0 ? `Showing the latest ${labels.length} of ${n} points.` : '' };
}

function compareTable(cmp) {
  const f = (v) => (v == null ? null : v);
  return {
    title: `${cmp.label} (${cmp.current} vs ${cmp.previous})`,
    columns: [{ key: 'metric', label: 'Metric' }, { key: 'current', label: 'This period', align: 'right' }, { key: 'previous', label: 'Comparison', align: 'right' }, { key: 'change', label: 'Change', align: 'right' }, { key: 'changePct', label: 'Change %', align: 'right' }],
    rows: (cmp.rows || []).slice(0, CAPS.rows).map((r) => ({ metric: cleanCell(r.metric), current: cleanCell(f(r.current)), previous: cleanCell(f(r.previous)), change: cleanCell(f(r.change)), changePct: cleanCell(f(r.changePct)) })),
    total: (cmp.rows || []).length, note: cmp.note ? String(cmp.note).slice(0, 400) : '',
  };
}

export function sectionFromVm({ crumb = '', title = '' }, vm) {
  vm = vm || {};
  const tables = [];
  if (vm.compare?.rows) tables.push(compareTable(vm.compare));
  for (const t of vm.tables || []) { if (tables.length >= CAPS.tables) break; if (t && Array.isArray(t.columns)) tables.push(tableOf(t)); }
  const computed = typeof vm.computed === 'string' ? plainPrices(vm.computed, null) : '';
  return {
    crumb: String(crumb).slice(0, 80), title: String(title).slice(0, 160),
    state: vm.state && vm.state !== 'ok' ? String(vm.state) : '', message: vm.message ? String(vm.message).slice(0, 400) : '',
    charts: (vm.charts || []).map(chartOf).filter(Boolean).slice(0, CAPS.charts),
    kpis: (vm.kpis || []).slice(0, 12).map((k) => ({ label: String(k.label ?? '').slice(0, 80), value: cleanCell(k.value), sub: k.sub ? String(k.sub).slice(0, 160) : '' })),
    tables,
    source: vm.source ? { name: String(vm.source.name || '').slice(0, 200), fetchedAt: vm.source.fetchedAt ? ymd(vm.source.fetchedAt) : null, cached: !!vm.source.cached, cost: typeof vm.source.cost === 'number' ? vm.source.cost : null } : null,
    computed: computed ? String(computed).slice(0, 600) : '',
  };
}

export function docFromReport(data) {
  const { report, widgets = [], project, brand, generatedAt, compare } = data;
  return fit({
    v: 1, title: String(report?.name || 'Report').slice(0, 190),
    subtitle: project ? `${project.name} - ${project.domain}` : '',
    brand: brand || null, generatedAt: ymd(generatedAt || new Date()),
    period: compare ? `Period ${compare.current}, compared to the ${compare.label} (${compare.previous})` : '',
    sections: widgets.slice(0, CAPS.sections).map((w) => sectionFromVm({ crumb: w.toolkit, title: w.title }, w.vm)),
  });
}

export function docFromTool({ toolkit, tool, project, vm, brand, generatedAt = new Date() }) {
  const target = (typeof vm?.target === 'string' && vm.target) || project?.domain || '';
  return fit({
    v: 1, title: String(tool.title).slice(0, 190), subtitle: [toolkit.title, target].filter(Boolean).join(' - '),
    brand: brand || null, generatedAt: ymd(generatedAt), period: '',
    sections: [sectionFromVm({ crumb: toolkit.title, title: tool.title }, vm)],
  });
}

// Keeps a document under the byte cap by halving the rows of every table until it fits (the PDF/XLSX/CSV of a
// stored snapshot then say how many rows were dropped through table.total).
export function fit(doc, max = CAPS.bytes) {
  let size = JSON.stringify(doc).length;
  let guard = 0;
  while (size > max && guard++ < 12) {
    for (const s of doc.sections) for (const t of s.tables) t.rows = t.rows.slice(0, Math.max(5, Math.floor(t.rows.length / 2)));
    size = JSON.stringify(doc).length;
  }
  return doc;
}

export function docTables(doc) {
  const out = [];
  // Excel needs sheet names that are unique within 31 characters, so each one starts with its number.
  const kpiTable = (s) => ({ columns: [{ key: 'metric', label: 'Metric' }, { key: 'value', label: 'Value' }, { key: 'note', label: 'Note' }], rows: s.kpis.map((k) => ({ metric: k.label, value: k.value, note: k.sub || '' })) });
  // A view with headline figures but no table still exports: its figures become a first sheet.
  for (const s of doc.sections || []) if (s.kpis?.length) out.push({ name: `${out.length + 1} ${doc.sections.length > 1 ? s.title : 'Key figures'}`.slice(0, 31), ...kpiTable(s) });
  for (const s of doc.sections || []) for (const t of s.tables || []) out.push({ name: `${out.length + 1} ${(doc.sections.length > 1 ? s.title : t.title)}`.slice(0, 31), columns: t.columns, rows: t.rows });
  return out;
}

export function docSlug(doc, fallback = 'report') {
  return String(doc?.title || fallback).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || fallback;
}
