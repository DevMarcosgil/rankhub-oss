// SEO lane S5: quarterly report cadence (pure date maths, the wider schedule column, the Schedules page, the job
// re-queue) and charts in the server PDF (series bounded in the view document, bars and lines really drawn).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, PDFRawStream, decodePDFRawStream } from '@cantoo/pdf-lib';

const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { tenant } = await import('./r13-seo.fixture.js');
const { nextRunFor, SCHEDULE_CADENCES } = await import('../src/tools/reports.js');
const { chartOf, docFromTool, docFromReport, CAPS } = await import('../src/engines/view-doc.js');
const { docPdf } = await import('../src/engines/doc-pdf.js');
const reportJob = await import('../src/jobs/report_email.js');
const { tick } = await import('../src/jobs.js');

let app;
before(async () => { assert.ok(ok, 'test DB required'); app = await buildApp({ logger: false }); });
beforeEach(resetTables);
after(async () => { await app?.close(); await closePool(); });

test('quarterly is three calendar months on, clamped to the month end; hourly is not a cadence', () => {
  const iso = (s) => nextRunFor('quarterly', new Date(s)).toISOString();
  assert.equal(iso('2026-10-17T08:00:00Z'), '2027-01-17T08:00:00.000Z');
  assert.equal(iso('2026-11-30T08:00:00Z'), '2027-02-28T08:00:00.000Z');
  assert.equal(iso('2027-11-30T08:00:00Z'), '2028-02-29T08:00:00.000Z');
  assert.equal(iso('2026-01-31T08:00:00Z'), '2026-04-30T08:00:00.000Z');
  assert.equal(iso('2026-12-15T23:59:00Z'), '2027-03-15T23:59:00.000Z');
  assert.equal(nextRunFor('monthly', new Date('2026-01-31T08:00:00Z')).toISOString(), '2026-02-28T08:00:00.000Z', 'monthly unchanged');
  assert.equal(nextRunFor('hourly', new Date()), null);
  assert.deepEqual(SCHEDULE_CADENCES, ['none', 'daily', 'weekly', 'monthly', 'quarterly']);
});

test('quarterly is stored (column is wide enough), queues the next send about 3 months out and re-queues itself', async () => {
  const t = await tenant(app, 'quarterly@example.com');
  const col = await one("SELECT character_maximum_length AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'reports' AND column_name = 'schedule'");
  assert.ok(Number(col.n ?? col.CHARACTER_MAXIMUM_LENGTH) >= 9);
  const r = await q('INSERT INTO reports (workspace_id, project_id, name, widgets, share_token, schedule, recipient) VALUES (?, ?, "CRR quarterly", "[]", ?, "none", NULL)', [t.workspaceId, t.projectId, 'b'.repeat(32)]);
  const page = await t.b.get('/reports/schedules');
  assert.match(page.body, /<option value="quarterly"/);
  const saved = await t.b.post('/reports/schedules?format=json', { action: 'cadence', report_id: r.insertId, schedule: 'quarterly', recipient: 'owner@example.com' });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.match(JSON.parse(saved.body).flash, /scheduled quarterly/);
  assert.equal((await one('SELECT schedule FROM reports')).schedule, 'quarterly');
  const job = await one('SELECT run_after FROM jobs WHERE type = "report_email"');
  const days = (new Date(job.run_after).getTime() - Date.now()) / 86400000;
  assert.ok(days > 88 && days < 93, `about three months out (${days} days)`);
  reportJob.deps.mail = { isConfigured: () => false, sendMail: async () => { throw new Error('must not send'); } };
  try { await q('UPDATE jobs SET run_after = NOW() WHERE type = "report_email"'); await tick(); } finally { reportJob.deps.mail = undefined; }
  const after = await one('SELECT state, run_after FROM jobs WHERE type = "report_email"');
  assert.equal(after.state, 'queued');
  const next = (new Date(after.run_after).getTime() - Date.now()) / 86400000;
  assert.ok(next > 88 && next < 93, 'quarterly re-queue');
  // creating a report with the cadence from the My Reports form keeps it (it used to fall back to none)
  const made = await t.b.post('/x/reports/new', { project: t.projectId, name: 'Q report', schedule: 'quarterly', recipient: 'a@example.com', widgets: ['seo/dashboard'] });
  assert.ok([200, 302].includes(made.statusCode), String(made.statusCode));
  assert.equal((await one('SELECT schedule FROM reports WHERE name = "Q report"')).schedule, 'quarterly');
  // a cadence we do not offer is stored as none
  await t.b.post('/reports/schedules', { action: 'cadence', report_id: r.insertId, schedule: 'hourly' });
  assert.equal((await one('SELECT schedule FROM reports WHERE id = ?', [r.insertId])).schedule, 'none');
});

// ------------------------------------------------------------------ charts
const days = Array.from({ length: 90 }, (_, i) => `2026-07-${String((i % 28) + 1).padStart(2, '0')}-${i}`);
const lineVm = { state: 'ok', kpis: [], tables: [], charts: [{ id: 'a', type: 'line', title: 'Visibility over time', labels: days, datasets: [{ label: 'Visibility %', data: days.map((_, i) => i * 0.5) }, { label: 'Rival', data: days.map((_, i) => (i % 7 === 0 ? 'x' : 20 + (i % 5))) }] }, { id: 'b', type: 'bar', title: 'New backlinks by month', labels: ['Jun', 'Jul', 'Aug', 'Sep', 'Oct'], datasets: [{ label: 'New', data: [4, 9, 0, 14, 6] }] }, { id: 'c', type: 'pie', title: 'ignored', labels: ['a'], datasets: [{ label: 'x', data: [1] }] }, { id: 'd', type: 'line', title: 'one point', labels: ['a'], datasets: [{ label: 'x', data: [1] }] }, null] };

test('chartOf keeps bar and line series, bounds points and series, turns bad values into gaps, drops unusable charts', () => {
  const doc = docFromTool({ toolkit: { title: 'SEO' }, tool: { title: 'Rank trend' }, project: { name: 'CRR', domain: 'c.test' }, vm: lineVm, brand: null, generatedAt: new Date('2026-10-17T00:00:00Z') });
  const charts = doc.sections[0].charts;
  assert.equal(charts.length, 2, 'pie, one-point line and null are dropped');
  const [line, bar] = charts;
  assert.equal(line.labels.length, CAPS.points);
  assert.equal(line.labels.at(-1), days[89], 'the latest points are kept');
  assert.match(line.note, /latest 60 of 90/);
  assert.equal(line.datasets[0].data.at(-1), 89 * 0.5);
  assert.equal(line.datasets[1].data.filter((v) => v == null).length, [...Array(90).keys()].slice(30).filter((i) => i % 7 === 0).length);
  assert.deepEqual(bar.datasets[0].data, [4, 9, 0, 14, 6]);
  assert.equal(bar.note, '');
  assert.equal(chartOf({ type: 'bar', labels: ['a'], datasets: [{ label: 'x', data: [null] }] }), null, 'all-null series is dropped');
  const many = chartOf({ type: 'bar', labels: ['a', 'b'], datasets: [1, 2, 3, 4, 5, 6].map((n) => ({ label: `s${n}`, data: [n, n] })) });
  assert.equal(many.datasets.length, CAPS.series);
  assert.doesNotThrow(() => JSON.stringify(doc));
  // old stored snapshots have no charts field at all and still render
  assert.deepEqual(docFromReport({ report: { name: 'R' }, widgets: [{ toolkit: 'SEO', title: 'W', vm: { state: 'ok', kpis: [], tables: [] } }], project: null, brand: null, generatedAt: new Date() }).sections[0].charts, []);
});

async function opCount(buf) {
  const pdf = await PDFDocument.load(buf);
  const ops = { re: 0, l: 0, c: 0 };
  for (const page of pdf.getPages()) {
    const streams = [].concat(page.node.Contents() ? (page.node.Contents().asArray ? page.node.Contents().asArray() : [page.node.Contents()]) : []);
    for (const ref of streams) {
      const st = pdf.context.lookup(ref);
      if (!(st instanceof PDFRawStream)) continue;
      const text = Buffer.from(decodePDFRawStream(st).decode()).toString('latin1');
      for (const line of text.split('\n')) { const t = line.trim(); if (t === '0 0 m') ops.re++; // pdf-lib draws a rectangle as a path starting at the origin of its own transform
      else if (/ re$/.test(t)) ops.re++; else if (/ l$/.test(t)) ops.l++; else if (/ c$/.test(t)) ops.c++; }
    }
  }
  return { ops, pages: pdf.getPageCount() };
}

test('the PDF draws a bar per value and a line segment per point; a chart-free document is unchanged', async () => {
  const base = { v: 1, title: 'Chart report', subtitle: '', brand: null, generatedAt: '2026-10-17T10:00:00Z', period: '' };
  const sec = (charts) => ({ crumb: 'SEO', title: 'Trends', state: '', message: '', kpis: [], tables: [], source: null, computed: '', charts });
  const none = await opCount(await docPdf({ ...base, sections: [sec([])] }));
  const bar = chartOf({ type: 'bar', title: 'Bars', labels: ['a', 'b', 'c', 'd', 'e'], datasets: [{ label: 'New', data: [4, 9, 0, 14, 6] }] });
  const withBar = await opCount(await docPdf({ ...base, sections: [sec([bar])] }));
  assert.equal(withBar.ops.re - none.ops.re, 5, 'one rectangle per bar (a zero bar is a hairline)');
  const line = chartOf({ type: 'line', title: 'Line', labels: ['a', 'b', 'c', 'd', 'e', 'f'], datasets: [{ label: 'Rank', data: [10, 8, null, 6, 5, 4] }] });
  const withLine = await opCount(await docPdf({ ...base, sections: [sec([line])] }));
  // 4 grid lines + 3 segments (the null gap splits a-b from d-e-f); each of the 5 drawn points is a circle (4 curves)
  assert.equal(withLine.ops.l - none.ops.l, 4 + 3);
  assert.equal(withLine.ops.c - none.ops.c, 5 * 4);
  // a tall report with charts paginates and still opens as a PDF
  const many = await docPdf({ ...base, sections: Array.from({ length: 12 }, () => sec([bar, line])) });
  assert.equal(many.subarray(0, 5).toString(), '%PDF-');
  assert.ok((await opCount(many)).pages >= 3);
  // hostile text in titles, labels and series names cannot break encoding
  const odd = chartOf({ type: 'bar', title: 'Café → \u{1F600} “q”', labels: ['–a', '\u{1F600}b'], datasets: [{ label: '→ x', data: [3, 4] }] });
  assert.equal((await docPdf({ ...base, sections: [sec([odd])] })).subarray(0, 5).toString(), '%PDF-');
  // negative values and flat series do not divide by zero
  const flat = chartOf({ type: 'line', title: 'Flat', labels: ['a', 'b', 'c'], datasets: [{ label: 'x', data: [5, 5, 5] }, { label: 'y', data: [-2, -1, -3] }] });
  assert.equal((await docPdf({ ...base, sections: [sec([flat])] })).subarray(0, 5).toString(), '%PDF-');
});
