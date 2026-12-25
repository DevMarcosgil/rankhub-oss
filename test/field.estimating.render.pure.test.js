// The estimate partials build a few rows as HTML strings; a label made from layout data must never reach the page as markup.
// Pure: renders views/partials/est-totals.ejs with ejs directly, no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { identity } from '../src/i18n.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ejs from 'ejs';
import { normalizeLayout } from '../src/field/estimating-math.js';

const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'views', 'partials', 'est-totals.ejs');
const usd = (c) => (c == null ? '' : `$${(Number(c) / 100).toFixed(2)}`);
const render = (layout, taxes) => ejs.renderFile(file, { tr: identity, E: { est: { layout }, x: { totals: { taxes, coverages: [] }, adjustments: [] }, usd, canEdit: false } });

test('a hostile layout value or tax name is escaped or coerced in the totals rows', async () => {
  const html = await render({ overhead_pct: '<img src=x onerror=alert(1)>', profit_pct: '"><script>alert(2)</script>' }, [{ name: '<img src=x onerror=alert(3)>', rate_pct: '<b>', amount_cents: 100 }]);
  assert.ok(!html.includes('<img'), 'no <img in the output');
  assert.ok(!html.includes('<script') && !html.includes('<b>'), 'no injected tags');
  assert.ok(html.includes('&lt;img src=x onerror=alert(3)&gt;'), 'the tax name shows as text');
  assert.ok(html.includes('Overhead 0 %') && html.includes('Profit 0 %'), 'non-numbers coerce to 0');
});

test('the layout save path turns a non-number into a number', () => {
  const lay = normalizeLayout({ overhead_pct: '<img onerror>', profit_pct: 'x', taxes: [{ name: 'T', rate_pct: '<b>' }] });
  assert.equal(lay.overhead_pct, 0); assert.equal(lay.profit_pct, 0); assert.equal(lay.taxes[0].rate_pct, 0);
});
