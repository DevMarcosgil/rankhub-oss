// Button-up §6-B money & dark-presale guard: /pricing, /es/pricing, signup views,
// and dark /founding-presale carry $37 hosted pricing with zero stale self-prices
// ($300, $500, $79, $199, $349 outside named competitor benchmarks), and
// RATE_LOCK_MONTHS remains 0.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pageByPath } from '../src/marketing/catalog.js';
import { renderMarketingPage } from '../src/marketing/render.js';
import { renderFoundingPresale } from '../src/marketing/founding-presale.js';
import { RATE_LOCK_MONTHS } from '../src/signup-billing.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const STALE_SELF_PRICES = /(?<!\d)\$(?:300|500|79|199|349)\b/g;

test('RATE_LOCK_MONTHS stays 0 matching founding-presale header comment', () => {
  assert.equal(RATE_LOCK_MONTHS, 0);
  const src = fs.readFileSync(path.join(ROOT, 'src/marketing/founding-presale.js'), 'utf8');
  assert.match(src, /RATE_LOCK_MONTHS = 0\b/);
  assert.doesNotMatch(src, /RATE_LOCK_MONTHS = 24\b/);
});

test('/pricing and /es/pricing render $37 hosted pricing with no stale self-prices', () => {
  for (const p of ['/pricing', '/es/pricing']) {
    const html = renderMarketingPage(pageByPath(p), { origin: 'https://verticalagent.app', signupEnabled: false, member: false });
    assert.match(html, /\$37\b/, `${p} must state $37`);
    // Strip the single named ServiceTitan benchmark ($245-$500 per tech) before scanning stale self-prices.
    const scrubbed = html.replace(/\$245-\$500\s+per\s+tech/gi, '');
    assert.deepEqual(scrubbed.match(STALE_SELF_PRICES) || [], [], `${p} must carry no stale self-prices`);
  }
});

test('signup views and dark /founding-presale render $37 with no stale self-prices', () => {
  for (const rel of ['views/public/founding-apply.ejs', 'views/public/paid-signup.ejs']) {
    const ejs = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.match(ejs, /\$37\b/, `${rel} must state $37`);
    assert.deepEqual(ejs.match(STALE_SELF_PRICES) || [], [], `${rel} must carry no stale self-prices`);
  }
  const presale = renderFoundingPresale({ origin: 'https://verticalagent.app', priceUsd: 37 });
  assert.match(presale, /\$37\b/, 'dark /founding-presale must state $37');
  assert.deepEqual(presale.match(STALE_SELF_PRICES) || [], [], 'dark /founding-presale must carry no stale self-prices');
});
