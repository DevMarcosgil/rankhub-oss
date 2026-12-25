// GHL parity W7.1 (no database): dashboard rules for filters, tokens, embeds, elements, permissions, time zones, trends, charts
// and CSV. Every safety rule (SQL built only from a whitelist with bound values, https-only sandboxed embeds, formula-safe
// export) has a failing case here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const R = await import('../src/crm/dashboard-rules.js');
const dw = await import('../src/crm/dashboard-widgets.js');
const { lostReasons } = await import('../src/crm/dashboard-w71-widgets.js');

const FIELDS = [{ field_key: 'budget', field_type: 'number', label: 'Budget', id: 7 }, { field_key: 'notes', field_type: 'text', label: 'Notes', id: 8 }];
const IDS = new Map([['budget', 7], ['notes', 8]]);

test('GHL-013 filter: whitelisted columns and operators only, depth and size capped', () => {
  const g = R.normalizeFilter({ op: 'or', items: [{ col: 'source', op: 'eq', value: 'Google' }, { op: 'and', items: [{ col: 'name', op: 'contains', value: 'Dee' }, { col: 'cf:budget', op: 'gt', value: '500' }] }] }, { source: 'contacts', fields: FIELDS });
  assert.equal(g.op, 'or'); assert.equal(R.filterCount(g), 3);
  assert.throws(() => R.normalizeFilter({ items: [{ col: 'password_hash', op: 'eq', value: 'x' }] }, { source: 'contacts' }), /Unknown filter field/);
  assert.throws(() => R.normalizeFilter({ items: [{ col: 'source; DROP TABLE x', op: 'eq', value: 'x' }] }, { source: 'contacts' }), /Unknown filter field/);
  assert.throws(() => R.normalizeFilter({ items: [{ col: 'name', op: 'regexp', value: 'x' }] }, { source: 'contacts' }), /does not work on/);
  assert.throws(() => R.normalizeFilter({ items: [{ col: 'name', op: 'gt', value: 'x' }] }, { source: 'contacts' }), /does not work on/);
  assert.throws(() => R.normalizeFilter({ items: [{ col: 'cf:nope', op: 'eq', value: 'x' }] }, { source: 'contacts', fields: FIELDS }), /Unknown filter field/);
  assert.throws(() => R.normalizeFilter({ items: [{ col: 'amount', op: 'gt', value: 'lots' }] }, { source: 'opportunities' }), /number/);
  assert.throws(() => R.normalizeFilter({ items: [{ col: 'created_at', op: 'gt', value: 'yesterday' }] }, { source: 'contacts' }), /date/);
  assert.throws(() => R.normalizeFilter({ items: [{ col: 'status', op: 'eq', value: 'maybe' }] }, { source: 'opportunities' }), /open, won, lost/);
  const deep = { op: 'and', items: [{ op: 'or', items: [{ op: 'and', items: [{ col: 'name', op: 'eq', value: 'a' }] }] }] };
  assert.throws(() => R.normalizeFilter(deep, { source: 'contacts' }), /nest/);
  const many = { items: Array.from({ length: R.MAX_CONDITIONS + 1 }, () => ({ col: 'name', op: 'eq', value: 'a' })) };
  assert.throws(() => R.normalizeFilter(many, { source: 'contacts' }), /up to 12/);
  assert.equal(R.normalizeFilter('', { source: 'contacts' }), null);
  assert.equal(R.normalizeFilter({ items: [] }, { source: 'contacts' }), null);
  assert.throws(() => R.normalizeFilter('{not json', { source: 'contacts' }), /not valid/);
});

test('GHL-013 filter: SQL has only table columns and ? marks, every value is bound (injection stays data)', () => {
  const evil = "x' OR 1=1; --";
  const g = R.normalizeFilter({ op: 'and', items: [{ col: 'name', op: 'contains', value: evil }, { col: 'source', op: 'neq', value: 'ok' }, { col: 'cf:notes', op: 'eq', value: evil }, { col: 'utm_source', op: 'starts', value: evil }] }, { source: 'contacts', fields: FIELDS });
  const c = R.compileFilter(g, { source: 'contacts', ids: IDS });
  assert.ok(!c.sql.includes(evil) && !c.sql.includes('DROP') && !c.sql.includes('1=1'), c.sql);
  assert.equal((c.sql.match(/\?/g) || []).length, c.args.length, 'one bound value per ? mark');
  assert.ok(c.args.includes(`%${evil}%`) && c.args.includes(evil));
  assert.match(c.sql, /^ AND \(/);
  assert.match(c.sql, /crm_contacts\.name LIKE \?/);
  assert.match(c.sql, /crm_submissions us/);
  assert.match(c.sql, /crm_custom_field_values fv WHERE fv\.field_id=\? AND fv\.record_id=crm_contacts\.id AND fv\.workspace_id=crm_contacts\.workspace_id/);
  // LIKE wildcards in a value are escaped, so "100%" does not match everything
  const w = R.compileFilter(R.normalizeFilter({ items: [{ col: 'name', op: 'contains', value: '100%_' }] }, { source: 'contacts' }), { source: 'contacts' });
  assert.deepEqual(w.args, ['%100\\%\\_%']);
});

test('GHL-013 filter: OR/AND grouping, money in cents, dates, owner, empty and custom-field numbers', () => {
  const g = R.normalizeFilter({ op: 'or', items: [{ col: 'amount', op: 'gte', value: '12.50' }, { op: 'and', items: [{ col: 'status', op: 'eq', value: 'won' }, { col: 'created_at', op: 'gte', value: '2026-01-01' }, { col: 'assignee_id', op: 'eq', value: '9' }] }] }, { source: 'opportunities' });
  const c = R.compileFilter(g, { source: 'opportunities' });
  assert.equal(c.sql, ' AND (crm_opportunities.amount_cents >= ? OR (crm_opportunities.status=? AND DATE(crm_opportunities.created_at) >= ? AND crm_opportunities.assignee_id=?))');
  assert.deepEqual(c.args, [1250, 'won', '2026-01-01', 9]);
  const e = R.compileFilter(R.normalizeFilter({ items: [{ col: 'email', op: 'empty' }, { col: 'cf:budget', op: 'lt', value: '5' }] }, { source: 'contacts', fields: FIELDS }), { source: 'contacts', ids: IDS });
  assert.match(e.sql, /\(crm_contacts\.email IS NULL OR crm_contacts\.email=''\)/);
  assert.match(e.sql, /CAST\(fv\.value_text AS DECIMAL\(20,4\)\) < \?/);
  assert.deepEqual(e.args, [7, 5]);
  assert.throws(() => R.compileFilter(R.normalizeFilter({ items: [{ col: 'cf:budget', op: 'eq', value: '1' }] }, { source: 'contacts', fields: FIELDS }), { source: 'contacts', ids: new Map() }), /removed/);
  const o = R.compileFilter(R.normalizeFilter({ items: [{ col: 'name', op: 'eq', value: 'Unit 4' }] }, { source: 'o3' }), { source: 'o3' });
  assert.match(o.sql, /crm_object_records\.name=\?/);
  assert.equal(R.compileFilter(null, { source: 'contacts' }).sql, '');
});

test('D-A1-081 tokens: user, location and custom values fill conditions; unknown tokens are empty', () => {
  const ctx = { user: { id: 4, name: 'Ana', email: 'a@example.com' }, location: { name: 'Acme Roofing' }, custom: { region: 'north' } };
  assert.equal(R.substituteTokens('{{user.name}} / {{ location.name }} / {{custom.region}} / {{custom.gone}} / {{foo.bar}}', ctx), 'Ana / Acme Roofing / north /  / ');
  const g = R.normalizeFilter({ items: [{ col: 'assignee_id', op: 'eq', value: '{{user.id}}' }, { col: 'title', op: 'contains', value: '{{custom.region}}' }] }, { source: 'opportunities' });
  const c = R.compileFilter(g, { source: 'opportunities', tokens: ctx });
  assert.deepEqual(c.args, [4, '%north%']);
});

test('D-A1-093 embed: https only, no javascript:/data:/http:, tokens only after the ?, values URL-encoded', () => {
  for (const bad of ['javascript:alert(1)', 'data:text/html,<script>1</script>', 'http://example.com/x', 'ftp://example.com', '//example.com/x', 'https://user:pw@example.com/', 'https://localhost/x', 'https://10.0.0.1/x', 'https://127.0.0.1/', 'https://[::1]/', 'https://intranet/x', 'https://example.com/a b', '']) {
    assert.throws(() => R.normalizeEmbedTemplate(bad), /./, bad);
  }
  assert.throws(() => R.normalizeEmbedTemplate('https://{{user.name}}.evil.example/x'), /part after \?/);
  assert.throws(() => R.normalizeEmbedTemplate('https://example.com/{{user.name}}/x'), /part after \?/);
  const t = R.normalizeEmbedTemplate('https://forms.example.com/embed?name={{user.name}}&mail={{user.email}}#loc={{location.name}}');
  const src = R.embedSrc(t, { user: { name: 'A&b=c/d', email: 'x@y.com' }, location: { name: 'Home & Co' } });
  assert.equal(src, 'https://forms.example.com/embed?name=A%26b%3Dc%2Fd&mail=x%40y.com#loc=Home%20%26%20Co');
  // a value that tries to break out stays inside its parameter
  const evil = R.embedSrc(t, { user: { name: '"><script>x</script>&redirect=javascript:1', email: '' }, location: { name: '' } });
  assert.ok(!evil.includes('<') && !evil.includes('"') && new URL(evil).searchParams.get('redirect') === null);
  assert.match(R.EMBED_SANDBOX, /allow-scripts/);
  assert.ok(!R.EMBED_SANDBOX.includes('allow-same-origin'), 'scripts plus same-origin would escape the sandbox');
  assert.ok(!R.EMBED_SANDBOX.includes('allow-top-navigation'));
});

test('F-129 / D-A1-094 elements: sticky, title, text, image and embed are cleaned; images are https only', () => {
  assert.deepEqual(R.normalizeElement('sticky', { text: '  Call Dee <b>today</b>  ', color: 'pink' }), { text: 'Call Dee <b>today</b>', color: 'pink' }); // stored as typed; the view escapes it
  assert.equal(R.normalizeElement('sticky', { text: 'x', color: 'neon' }).color, 'yellow');
  assert.throws(() => R.normalizeElement('sticky', { text: '   ' }), /Write the note/);
  assert.equal(R.normalizeElement('sticky', { text: 'a'.repeat(5000) }).text.length, 2000);
  assert.deepEqual(R.normalizeElement('title', { text: 'Weekly numbers', size: 'small' }), { text: 'Weekly numbers', size: 'small' });
  assert.equal(R.normalizeElement('text', { text: 'a'.repeat(9000) }).text.length, 5000);
  assert.deepEqual(R.normalizeElement('image', { url: 'https://cdn.example.com/logo.png', alt: 'Logo' }), { url: 'https://cdn.example.com/logo.png', alt: 'Logo' });
  assert.throws(() => R.normalizeElement('image', { url: 'javascript:alert(1)' }), /https/);
  assert.throws(() => R.normalizeElement('image', { url: 'data:image/svg+xml;base64,PHN2Zz4=' }), /https/);
  assert.throws(() => R.normalizeElement('image', { url: 'http://cdn.example.com/a.png' }), /https/);
  assert.equal(R.normalizeElement('embed', { url: 'https://example.com/e', height: 5000 }).height, 1200);
  assert.equal(R.normalizeElement('embed', { url: 'https://example.com/e', height: 10 }).height, 200);
  assert.throws(() => R.normalizeElement('script', { text: 'x' }), /sticky note/);
  assert.equal(R.elementIdOfKey(R.elementKey(12)), 12);
  assert.equal(R.elementIdOfKey('el_0'), null);
  assert.equal(R.elementIdOfKey('cw_3'), null);
  assert.deepEqual(dw.normalizeWidgets(['el_4', 'funnel', 'el_x']), ['el_4', 'funnel'], 'element keys ride in the layout');
});

test('GHL-020 permissions: owner/admin/creator full, role rows apply, no row = view, none hides, export is separate', () => {
  assert.deepEqual(R.effectiveAccess({ role: 'owner' }), { level: 'full', canExport: true });
  assert.deepEqual(R.effectiveAccess({ role: 'admin', perms: [{ role: 'admin', level: 'none' }] }), { level: 'full', canExport: true }, 'an admin cannot be locked out');
  assert.deepEqual(R.effectiveAccess({ role: 'member', isCreator: true, perms: [{ role: 'member', level: 'view' }] }), { level: 'full', canExport: true });
  assert.deepEqual(R.effectiveAccess({ role: 'member' }), { level: 'view', canExport: false });
  const perms = [{ role: 'member', level: 'edit', can_export: 1 }, { role: 'viewer', level: 'none', can_export: 1 }];
  assert.deepEqual(R.effectiveAccess({ role: 'member', perms }), { level: 'edit', canExport: true });
  assert.deepEqual(R.effectiveAccess({ role: 'viewer', perms }), { level: 'none', canExport: false }, 'no access means no export');
  assert.deepEqual(R.normalizePerms({ level_member: 'edit', export_member: 'on', level_viewer: 'view' }), [{ role: 'member', level: 'edit', can_export: 1 }, { role: 'viewer', level: 'view', can_export: 0 }]);
  assert.throws(() => R.normalizePerms({ level_member: 'root' }), /none, view, edit or full/);
  assert.ok(R.levelAtLeast('full', 'edit') && !R.levelAtLeast('view', 'edit') && !R.levelAtLeast('none', 'view'));
});

test('D-A1-097 time zone: custom days start and end at local midnight, daylight saving included', () => {
  assert.equal(R.validTimezone(''), '');
  assert.equal(R.validTimezone('America/New_York'), 'America/New_York');
  assert.throws(() => R.validTimezone('Mars/Olympus'), /time zone/);
  assert.throws(() => R.validTimezone('x; DROP'), /time zone/);
  assert.equal(new Date(R.zonedInstant('2026-01-15', 'America/New_York')).toISOString(), '2026-01-15T05:00:00.000Z');
  assert.equal(new Date(R.zonedInstant('2026-07-15', 'America/New_York')).toISOString(), '2026-07-15T04:00:00.000Z');
  assert.equal(new Date(R.zonedInstant('2026-07-15', 'America/New_York', true)).toISOString(), '2026-07-16T03:59:59.999Z');
  assert.equal(new Date(R.zonedInstant('2026-03-08', 'America/New_York')).toISOString(), '2026-03-08T05:00:00.000Z', 'the day DST starts');
  assert.equal(new Date(R.zonedInstant('2026-03-09', 'America/New_York')).toISOString(), '2026-03-09T04:00:00.000Z');
  assert.equal(new Date(R.zonedInstant('2026-05-01', 'Asia/Kolkata')).toISOString(), '2026-04-30T18:30:00.000Z');
  assert.equal(new Date(R.zonedInstant('2026-05-01', '')).toISOString(), '2026-05-01T00:00:00.000Z');
  const now = Date.parse('2026-07-15T02:30:00Z'); // still the 14th in New York
  assert.equal(new Date(R.dayStartMs(now, 'America/New_York')).toISOString(), '2026-07-14T04:00:00.000Z');
  assert.equal(new Date(R.dayStartMs(now, '')).toISOString(), '2026-07-15T00:00:00.000Z');
  const w = dw.resolveWindowTz({ from: '2026-07-01', to: '2026-07-02' }, 'America/New_York');
  assert.equal(w.from.toISOString(), '2026-07-01T04:00:00.000Z');
  assert.equal(w.to.toISOString(), '2026-07-03T03:59:59.999Z');
  assert.equal(dw.resolveWindowTz({ from: '2026-07-01', to: '2026-07-02' }, '').from.toISOString(), '2026-07-01T00:00:00.000Z', 'no zone = UTC as before');
  const rows = [{ assignee: null, due: Date.parse('2026-07-14T20:00:00Z'), completed: null, skipped: null }];
  assert.equal(dw.tasksSummary(rows, { from: new Date(0), to: null }, now, new Map(), 'America/New_York').dueToday, 1, 'due 4pm New York on the 14th is due today there');
  assert.equal(dw.tasksSummary(rows, { from: new Date(0), to: null }, now, new Map(), '').dueToday, 0, 'but yesterday in UTC');
});

test('D-A1-078 trend badge: direction, percent and whether the direction is good', () => {
  assert.deepEqual(R.trendOf(120, 100, 'up'), { dir: 'up', pct: 20, delta: 20, tone: 'good', label: 'Up 20% from the period before' });
  assert.equal(R.trendOf(120, 100, 'down').tone, 'bad');
  assert.equal(R.trendOf(80, 100, 'down').tone, 'good', 'fewer lost deals is good when down is good');
  assert.equal(R.trendOf(80, 100, 'up').tone, 'bad');
  assert.equal(R.trendOf(80, 100, 'none').tone, 'neutral');
  assert.equal(R.trendOf(5, 5, 'up').dir, 'flat');
  assert.equal(R.trendOf(5, 5, 'up').tone, 'neutral');
  assert.equal(R.trendOf(5, 0, 'up').pct, null);
  assert.equal(R.trendOf('$1,250.00', '$1,000.00', 'up').pct, 25);
  assert.equal(R.trendOf('12.5%', '10%', 'up').delta, 2.5);
  assert.equal(R.trendOf('—', 4, 'up'), null);
  assert.equal(R.trendOf('Hidden', 4, 'up'), null);
  const kp = R.withTrends([{ label: 'A', value: 3 }, { label: 'B', value: 'x' }, { label: 'C', value: 1 }], [{ label: 'A', value: 2 }, { label: 'B', value: 'y' }], 'up');
  assert.equal(kp[0].trend.dir, 'up');
  assert.equal(kp[1].trend, undefined);
  assert.equal(kp[2].trend, undefined);
  const win = { from: new Date('2026-06-01T00:00:00Z'), to: new Date('2026-06-30T00:00:00Z') };
  const p = R.previousWindow(win);
  assert.equal(p.to.getTime(), win.from.getTime() - 1);
  assert.equal(win.from.getTime() - p.from.getTime(), win.to.getTime() - win.from.getTime());
  assert.ok(dw.TREND_KEYS.has('opportunity_status') && dw.TREND_KEYS.has('email_activity') && !dw.TREND_KEYS.has('key_numbers') && !dw.TREND_KEYS.has('tasks'), 'only windowed widgets get a badge');
});

test('GHL-013 chart picker and D-A1-080 settings: bar and donut from a table, themes and sizes validated', () => {
  const table = { columns: [{ key: 'status', label: 'Status' }, { key: 'deals', label: 'Opportunities', kind: 'int' }], rows: [{ status: 'Open', deals: 6 }, { status: 'Won', deals: 3 }, { status: 'Lost', deals: 1 }] };
  const bar = R.chartData(table, 'bar');
  assert.equal(bar.total, 10);
  assert.deepEqual(bar.points.map((p) => p.pct), [60, 30, 10]);
  assert.equal(bar.points[0].bar, 100);
  assert.equal(R.donutStops(R.chartData(table, 'donut').points), 'var(--chart-1) 0% 60%, var(--chart-2) 60% 90%, var(--chart-3) 90% 100%');
  assert.equal(R.chartData(table, 'table'), null);
  assert.equal(R.chartData({ columns: [{ key: 'a', label: 'A' }], rows: [] }, 'bar'), null);
  assert.equal(R.chartData({ columns: table.columns, rows: [{ status: 'x', deals: 0 }] }, 'bar'), null, 'nothing to draw');
  const st = R.normalizeWidgetSettings({ chart: 'donut', theme: 'green', trend_good: 'down', w: 2, h: 3 }, {});
  assert.deepEqual(st, { chart: 'donut', theme: 'green', trend_good: 'down', w: 2, h: 3 });
  assert.deepEqual(R.normalizeWidgetSettings({ chart: 'default', theme: 'default' }, st), { trend_good: 'down', w: 2, h: 3 }, 'defaults are not stored');
  assert.throws(() => R.normalizeWidgetSettings({ chart: 'pie3d' }, {}), /table, bar or donut/);
  assert.throws(() => R.normalizeWidgetSettings({ theme: 'url(javascript:1)' }, {}), /themes/);
  assert.throws(() => R.normalizeWidgetSettings({ w: 9 }, {}), /size/);
  assert.throws(() => R.normalizeWidgetSettings({ filter: { items: [] } }, {}), /widgets you built/);
  assert.deepEqual(R.normalizeDashboardSettings({ timezone: 'America/Chicago', theme: 'rose', quick: { user: '4', source: 'Google', mine: '1' } }), { timezone: 'America/Chicago', theme: 'rose', quick: { user: 4, source: 'Google', mine: true } });
  assert.deepEqual(R.normalizeDashboardSettings({ timezone: '', theme: 'default', quick: {} }, { timezone: 'UTC', theme: 'rose' }), {});
  assert.equal(R.normalizeQuick({ user: 'abc', source: ` ${'x'.repeat(200)}` }).user, null);
});

test('D-A1-099 export: every cell is formula-safe, quotes are doubled', () => {
  const csv = R.sectionsCsv([{ title: '=HYPERLINK("http://evil")', kpis: [{ label: 'Leads', value: 12, sub: '+cmd|calc' }], tables: [{ title: 'By source', columns: [{ key: 'name', label: 'Name' }, { key: 'n', label: 'Count' }], rows: [{ name: '=1+1', n: 3 }, { name: 'a "quoted" one', n: -4 }, { name: '@SUM(A1)', n: 0 }] }] }]);
  assert.ok(csv.includes('"\'=HYPERLINK(""http://evil"")"'), csv);
  assert.ok(csv.includes('"\'+cmd|calc"') && csv.includes('"\'=1+1"') && csv.includes('"\'@SUM(A1)"'));
  assert.ok(csv.includes('"a ""quoted"" one"') && csv.includes('"-4"'), 'a plain negative number stays a number');
});

test('GHL-018 lost reasons: lost deals in the window by reason, unknown reasons counted once', () => {
  const NOW = Date.parse('2026-06-30T12:00:00Z'); const DAY = 86400000;
  const d = (o) => ({ id: 1, contact_id: 1, status: 'lost', cents: 1000, created: NOW - 20 * DAY, closed: NOW - 5 * DAY, closedSource: '', assignee: null, stage_id: 1, pipeline_id: null, lost: null, ...o });
  const deals = [d({ lost: 1 }), d({ lost: 1, cents: 500 }), d({ lost: 2 }), d({ lost: null }), d({ lost: 99 }), d({ status: 'won', lost: 1 }), d({ lost: 1, closed: NOW - 90 * DAY })];
  const r = lostReasons(deals, { from: new Date(NOW - 30 * DAY), to: null }, new Map([[1, 'Price'], [2, 'Timing']]), dw.statusDate);
  assert.equal(r.total, 5);
  assert.equal(r.totalCents, 4500);
  assert.deepEqual(r.rows.map((x) => [x.reason, x.deals, x.share]), [['No reason recorded', 2, '40%'], ['Price', 2, '40%'], ['Timing', 1, '20%']]);
  assert.equal(lostReasons([], { from: new Date(0), to: null }, new Map(), dw.statusDate).total, 0);
});

test('GHL-019 / D-A1-095 catalogue: the new widgets are optional (the standard dashboard is unchanged) and carry a category for the gallery', () => {
  for (const k of ['lost_reasons', 'email_activity', 'sms_activity', 'conversation_sla', 'call_activity', 'site_visitors', 'appointments_by_service', 'rentals_activity', 'utm_attribution']) {
    const w = dw.WIDGETS.find((x) => x.key === k);
    assert.ok(w && w.optional && w.category && w.blurb, k);
    assert.ok(!dw.DEFAULT_ORDER.includes(k));
  }
  assert.deepEqual(dw.DEFAULT_ORDER.slice(0, 3), ['key_numbers', 'stages_distribution', 'new_contacts_by_source']);
});
