// GHL parity lane D (dashboards and reporting), pure rules: src/crm/dash-extras-rules.js. No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as X from '../src/crm/dash-extras-rules.js';

const table = { columns: [{ key: 'label', label: 'Stage' }, { key: 'count', label: 'Deals', kind: 'int' }], rows: [{ label: 'New', count: 4 }, { label: 'Quoted', count: 2 }, { label: 'Won', count: 0 }] };

test('GHL-013: column and line charts only with the flag; bar and donut unchanged', () => {
  assert.deepEqual(X.chartsAllowed(false), ['default', 'table', 'bar', 'donut']);
  assert.deepEqual(X.chartsAllowed(true), ['default', 'table', 'bar', 'donut', 'column', 'line']);
  assert.equal(X.chartDataX(table, 'line', false), null);
  assert.equal(X.chartDataX(table, 'bar', false).type, 'bar');
  const col = X.chartDataX(table, 'column');
  assert.equal(col.type, 'column');
  assert.deepEqual(col.points.map((p) => p.bar), [100, 50, 2]);
  const line = X.chartDataX(table, 'line');
  assert.equal(line.polyline, '0,2 50,20 100,38');
  assert.equal(X.chartDataX({ columns: table.columns, rows: [] }, 'line'), null);
  assert.equal(X.chartDataX(table, 'pie'), null);
});

test('GHL-013: filter rows read back from a stored group; nested groups stay in the JSON box', () => {
  assert.deepEqual(X.filterRowsOf(null), { op: 'and', rows: [], nested: false });
  const flat = X.filterRowsOf({ op: 'or', items: [{ col: 'source', op: 'eq', value: 'Google' }, { col: 'email', op: 'empty', value: '' }] });
  assert.equal(flat.op, 'or'); assert.equal(flat.rows.length, 2); assert.equal(flat.nested, false);
  const nested = X.filterRowsOf({ op: 'and', items: [{ col: 'source', op: 'eq', value: 'x' }, { op: 'or', items: [{ col: 'name', op: 'eq', value: 'y' }] }] });
  assert.equal(nested.nested, true); assert.equal(nested.rows.length, 1);
});

test('D-A1-080: a theme needs a name and two #rrggbb colours; a dark background or an invisible accent is refused', () => {
  assert.deepEqual(X.normalizeTheme({ name: '  Brand  ', accent: '#1D5FD8', soft: '#eef4ff' }), { name: 'Brand', accent: '#1d5fd8', soft: '#eef4ff' });
  assert.throws(() => X.normalizeTheme({ name: '', accent: '#1d5fd8', soft: '#ffffff' }), /Name the theme/);
  assert.throws(() => X.normalizeTheme({ name: 'x', accent: 'red', soft: '#ffffff' }), /accent colour must be a colour/);
  assert.throws(() => X.normalizeTheme({ name: 'x', accent: '#1d5fd8', soft: 'url(x)' }), /background colour must be a colour/);
  assert.throws(() => X.normalizeTheme({ name: 'x', accent: '#1d5fd8', soft: '#333333' }), /too dark/);
  assert.throws(() => X.normalizeTheme({ name: 'x', accent: '#fefefe', soft: '#ffffff' }), /too close/);
  assert.equal(X.contrast('#000000', '#ffffff'), 21);
  assert.equal(X.themeKey(12), 'c12');
  assert.equal(X.themeIdOfKey('c12'), 12);
  assert.equal(X.themeIdOfKey('blue'), null);
  assert.equal(X.themeIdOfKey('c0'), null);
});

test('D-A1-082: formulas parse to a safe expression; precedence, brackets and unary minus work; bad input is refused', () => {
  const run = (f, v) => X.evalFormula(X.parseFormula(f, Object.keys(v)), v);
  assert.equal(run('A / B * 100', { A: 3, B: 4 }), 75);
  assert.equal(run('A + B * 2', { A: 1, B: 2 }), 5);
  assert.equal(run('(A + B) * 2', { A: 1, B: 2 }), 6);
  assert.equal(run('-A + 10', { A: 4 }), 6);
  assert.equal(run('A - -B', { A: 1, B: 2 }), 3);
  assert.equal(run('2 * -(A - B)', { A: 5, B: 2 }), -6);
  assert.equal(run('A / B', { A: 1, B: 0 }), null, 'divide by zero is a dash, not 0');
  assert.equal(run('A + B', { A: 1, B: null }), null, 'a metric without a value is a dash');
  assert.throws(() => X.parseFormula('A +', ['A']), /not complete/);
  assert.throws(() => X.parseFormula('A B', ['A', 'B']), /not complete/);
  assert.throws(() => X.parseFormula('(A + 1', ['A']), /brackets/);
  assert.throws(() => X.parseFormula('A + 1)', ['A']), /brackets/);
  assert.throws(() => X.parseFormula('A + C', ['A']), /Pick a saved metric for C/);
  assert.throws(() => X.parseFormula('Math.max(A)', ['A']), /letters A to F/);
  assert.throws(() => X.parseFormula('A; B', ['A', 'B']), /can hold the letters/);
  assert.throws(() => X.parseFormula('', []), /Write the formula/);
  assert.throws(() => X.parseFormula(`A${' + 1'.repeat(40)}`, ['A']), /under 120/);
});

test('D-A1-082: a formula metric keeps only the metrics it uses; formulas of formulas and unknown metrics are refused', () => {
  const metrics = [{ id: 1, name: 'Won', config: { source: 'opportunities', agg: 'count' } }, { id: 2, name: 'All', config: { source: 'opportunities', agg: 'count' } }, { id: 3, name: 'F', config: { kind: 'formula' } }];
  const f = X.normalizeFormula({ formula: 'a / b * 100', var_A: '1', var_B: '2', var_C: '2', show_as: 'percent', target: '25' }, metrics);
  assert.deepEqual(f, { kind: 'formula', formula: 'A / B * 100', vars: { A: 1, B: 2 }, format: 'percent', target: 25 });
  assert.throws(() => X.normalizeFormula({ formula: 'A', var_A: '3' }, metrics), /not other formulas/);
  assert.throws(() => X.normalizeFormula({ formula: 'A', var_A: '99' }, metrics), /not found/);
  assert.throws(() => X.normalizeFormula({ formula: '1 + 2' }, metrics), /at least one saved metric/);
  assert.equal(X.normalizeTarget(''), null);
  assert.equal(X.normalizeTarget('$1,250.5'), 1250.5);
  assert.throws(() => X.normalizeTarget('lots'), /must be a number/);
  assert.deepEqual(X.compareToTarget(80, 100), { diff: -20, pct: 80, reached: false });
  assert.deepEqual(X.compareToTarget(5, 0), { diff: 5, pct: null, reached: true });
  assert.equal(X.compareToTarget(null, 10), null);
});

test('D-A1-078: recorded values give a trend with the day it compares with; no earlier day means no badge', () => {
  const kpis = [{ label: 'Open pipeline', value: '$1,200.00' }, { label: 'Overdue tasks', value: 3 }, { label: 'Invoices owed', value: 'Hidden' }, { label: 'Win rate', value: '—' }];
  assert.deepEqual(X.historyValues(kpis), [{ label: 'Open pipeline', value: 1200 }, { label: 'Overdue tasks', value: 3 }]);
  const rows = [
    { label: 'Open pipeline', day: '2026-11-01', value: 1000 }, { label: 'Open pipeline', day: '2026-11-05', value: 1500 },
    { label: 'Overdue tasks', day: '2026-11-13', value: 9 }, // today: not a comparison
    { label: 'Open pipeline', day: '2026-09-01', value: 50 }, // before the window
  ];
  const out = X.historyTrends(kpis, rows, 'up', { sinceDay: '2026-10-14', today: '2026-11-13' });
  assert.equal(out[0].trend.dir, 'up'); assert.equal(out[0].trend.pct, 20); assert.equal(out[0].trend.tone, 'good'); assert.equal(out[0].trend.since, '2026-11-01');
  assert.match(out[0].trend.label, /^Up 20% since 2026-11-01 \(the value this dashboard recorded that day\)$/);
  assert.equal(out[1].trend, undefined);
  assert.equal(out[2].trend, undefined);
  const down = X.historyTrends([{ label: 'Overdue tasks', value: 2 }], [{ label: 'Overdue tasks', day: '2026-11-10', value: 4 }], 'down', { sinceDay: '2026-11-01', today: '2026-11-13' });
  assert.equal(down[0].trend.tone, 'good'); assert.equal(down[0].trend.dir, 'down');
  assert.equal(X.historyEligible('tasks'), true); assert.equal(X.historyEligible('opportunity_status'), false); assert.equal(X.historyEligible('cw_4', true), true);
});

test('GHL-375: stage-to-stage conversion counts only what the log shows, from the day it starts', () => {
  const stages = [
    { id: 1, name: 'New', position: 0, kind: 'open', pipeline_id: 9, pipeline: 'Sales' }, { id: 2, name: 'Quoted', position: 1, kind: 'open', pipeline_id: 9, pipeline: 'Sales' },
    { id: 3, name: 'Won', position: 2, kind: 'won', pipeline_id: 9, pipeline: 'Sales' }, { id: 4, name: 'Lost', position: 3, kind: 'lost', pipeline_id: 9, pipeline: 'Sales' },
  ];
  const T = (d) => Date.parse(`2026-11-${String(d).padStart(2, '0')}T12:00:00Z`);
  const since = T(2);
  const deals = [
    { id: 10, created: T(3), stage_id: 3 }, // created in New after the log started, moved to Quoted then Won
    { id: 11, created: T(3), stage_id: 4 }, // New -> Lost: entered New, did not move on (Lost is not "further along")
    { id: 12, created: T(1), stage_id: 2 }, // created BEFORE the log: only its logged move into Quoted counts
    { id: 13, created: T(4), stage_id: 1 }, // never moved: entered New at creation
  ];
  const moves = [
    { deal: 10, from: 1, to: 2, at: T(5) }, { deal: 10, from: 2, to: 3, at: T(6) },
    { deal: 11, from: 1, to: 4, at: T(5) },
    { deal: 12, from: 1, to: 2, at: T(5) },
  ];
  const rows = X.stageConversion({ stages, deals, moves, since, win: { from: new Date(T(1)), to: null } });
  assert.deepEqual(rows, [
    { pipeline: 'Sales', from: 'New', to: 'Quoted', entered: 3, movedOn: 1, rate: 33.3 },
    { pipeline: 'Sales', from: 'Quoted', to: 'Won', entered: 2, movedOn: 1, rate: 50 },
  ]);
  assert.deepEqual(X.stageConversion({ stages, deals, moves: [], since: null, win: { from: new Date(0), to: null } }).map((r) => r.entered), [0, 0]);
});

test('D-A1-098: copy names never clash; settings that cannot travel are dropped and named', () => {
  assert.equal(X.copyName('Sales', []), 'Sales (copy)');
  assert.equal(X.copyName('Sales', ['Sales (copy)']), 'Sales (copy 2)');
  assert.equal(X.copyName('x'.repeat(80), []).length, 80);
  const s = { dash: { pipeline: 4, quick: { user: 7, source: 'Google', mine: false }, theme: 'blue' }, widgets: { cw_1: { filter: { op: 'and', items: [{ col: 'assignee_id', op: 'eq', value: '7' }] } }, cw_2: { filter: { op: 'and', items: [{ col: 'title', op: 'eq', value: 'x' }] } } } };
  const same = X.portableSettings(s, { sameProject: false, sameWorkspace: true });
  assert.equal(same.dash.pipeline, undefined); assert.equal(same.dash.quick.user, 7); assert.ok(same.widgets.cw_1.filter);
  assert.deepEqual(same.dropped, ['the saved pipeline filter']);
  const other = X.portableSettings(s, { sameProject: false, sameWorkspace: false });
  assert.equal(other.dash.quick.user, null); assert.equal(other.widgets.cw_1.filter, undefined); assert.ok(other.widgets.cw_2.filter);
  assert.equal(other.dropped.length, 3);
});

test('D-A5-056: the state map shades states by visits; unknown regions are ignored', () => {
  const tiles = X.stateTiles([{ label: 'KY', n: 10 }, { label: 'oh', n: 2 }, { label: 'Kentucky', n: 99 }, { label: 'ZZ', n: 5 }]);
  const by = Object.fromEntries(tiles.map((t) => [t.code, t]));
  assert.equal(tiles.length, 51);
  assert.equal(by.KY.shade, 5); assert.equal(by.KY.n, 10);
  assert.equal(by.OH.shade, 1); assert.equal(by.OH.n, 2);
  assert.equal(by.TX.shade, 0);
  assert.deepEqual([by.KY.col, by.KY.row], [7, 5]);
  assert.ok(X.stateTiles([]).every((t) => t.shade === 0));
});
