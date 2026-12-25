// test/agency.pure.test.js - the pure parts of the agency / SaaS / OAuth lane (no database): validators, pricing math,
// commission math, PKCE, workflow-JSON rewriting. Each assertion can fail: the inputs below include the hostile cases.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hexColor, safeUrl, hostname, dollarsToCents, cents, pct, cleanText, periodBounds, validPeriod, AgencyError } from '../src/agency/util.js';
import { priceUsage, pickRule } from '../src/agency/rebilling.js';
import { computeCommissions } from '../src/agency/affiliates.js';
import { monthlyCents } from '../src/agency/saas.js';
import { exportWorkflowJson, importWorkflowJson, parseSections } from '../src/agency/snapshots.js';
import { brandCss } from '../src/agency/core.js';
import { pkceChallenge, pkceOk, parseScopes, parseRedirects, redirectWith, isOAuthHeader, oauthAllowed, metadata, ACCESS_RX } from '../src/oauth/provider.js';

const throwsAgency = (fn, status) => assert.throws(fn, (e) => e instanceof AgencyError && (status ? e.status === status : true));

test('colours: only #rrggbb, lower-cased; script and css injection are refused', () => {
  assert.equal(hexColor('#1A2B3C'), '#1a2b3c');
  assert.equal(hexColor(''), '');
  for (const bad of ['red', '#12345', '#12345g', 'url(javascript:1)', '#fff;}body{display:none', '#1a2b3c ;']) throwsAgency(() => hexColor(bad), 400);
  assert.equal(brandCss({ primary_color: '#1a2b3c', accent_color: '' }), ':root{--accent:#1a2b3c}');
  assert.equal(brandCss({ primary_color: '</style><script>', accent_color: 'x' }), '', 'a stored value that is not hex never reaches the stylesheet');
  assert.equal(brandCss(null), '');
});

test('urls: https only, no credentials, no whitespace; localhost http only where allowed', () => {
  assert.equal(safeUrl('https://example.com/logo.png'), 'https://example.com/logo.png');
  for (const bad of ['http://example.com/x', 'javascript:alert(1)', 'https://user:pw@example.com', 'https://exa mple.com', 'data:text/html,hi', 'ftp://x.com']) throwsAgency(() => safeUrl(bad), 400);
  throwsAgency(() => safeUrl('http://localhost:3000/cb'), 400);
  assert.equal(safeUrl('http://localhost:3000/cb', { allowLocalHttp: true }), 'http://localhost:3000/cb');
  throwsAgency(() => safeUrl('http://evil.com/cb', { allowLocalHttp: true }), 400);
});

test('hostnames: real names only, never an IP, a single label or a RankHub address', () => {
  assert.equal(hostname('App.Example.com.'), 'app.example.com');
  for (const bad of ['localhost', '10.0.0.1', 'a_b.example.com', 'exa mple.com', 'https://example.com', 'example.com/path', '-bad.example.com', '']) throwsAgency(() => hostname(bad), 400);
  throwsAgency(() => hostname('x.ops.example.com', { blocked: ['ops.example.com'] }), 400);
  throwsAgency(() => hostname('ops.example.com', { blocked: ['ops.example.com'] }), 400);
});

test('money: dollars become whole cents without float drift; junk is refused', () => {
  assert.equal(dollarsToCents('49'), 4900);
  assert.equal(dollarsToCents('49.5'), 4950);
  assert.equal(dollarsToCents('$0.07'), 7);
  assert.equal(dollarsToCents('19.99'), 1999);
  for (const bad of ['-1', '1.234', 'abc', '1e3', '1,000']) throwsAgency(() => dollarsToCents(bad), 400);
  assert.equal(cents(12), 12);
  throwsAgency(() => cents(1.5), 400);
  throwsAgency(() => cents(-1), 400);
  assert.equal(pct('12.345'), 12.35);
  throwsAgency(() => pct('NaN'), 400);
  assert.equal(monthlyCents(12000, 12), 1000);
  assert.equal(monthlyCents(null, 1), 0);
});

test('text and periods', () => {
  assert.equal(cleanText('  a\u0000b \n c  ', 10), 'a b c');
  throwsAgency(() => cleanText('   ', 10, { required: true }), 400);
  assert.equal(validPeriod('2026-10'), '2026-10');
  for (const bad of ['2026-13', '2026-1', '26-10', '2026/10']) throwsAgency(() => validPeriod(bad), 400);
  const b = periodBounds('2026-12');
  assert.equal(b.start.toISOString(), '2026-12-01T00:00:00.000Z');
  assert.equal(b.end.toISOString(), '2027-01-01T00:00:00.000Z');
});

test('usage pricing: no rule bills at cost; markup adds a percent; a fixed unit price replaces both; disabled bills at cost', () => {
  assert.deepEqual(priceUsage({ costCents: 1000, units: 5, rule: null }), { chargeCents: 1000, markupPct: 0, basis: 'cost' });
  assert.equal(priceUsage({ costCents: 1000, rule: { enabled: 1, markup_pct: 25 } }).chargeCents, 1250);
  assert.equal(priceUsage({ costCents: 333, rule: { enabled: 1, markup_pct: 10 } }).chargeCents, 366);
  assert.equal(priceUsage({ costCents: 1000, units: 40, rule: { enabled: 1, markup_pct: 25, fixed_unit_cents: 7 } }).chargeCents, 280);
  assert.equal(priceUsage({ costCents: 1000, rule: { enabled: 0, markup_pct: 50 } }).chargeCents, 1000);
  const rules = [{ sub_workspace_id: null, category: 'sms', markup_pct: 10 }, { sub_workspace_id: 7, category: 'sms', markup_pct: 30 }, { sub_workspace_id: 8, category: 'email', markup_pct: 99 }];
  assert.equal(pickRule(rules, 7, 'sms').markup_pct, 30, 'the account rule beats the default');
  assert.equal(pickRule(rules, 9, 'sms').markup_pct, 10, 'another account gets the default');
  assert.equal(pickRule(rules, 7, 'email'), null, 'another account\'s rule never applies');
});

test('commissions: tier 1, tier 2, the upgrade split, and nothing when unset', () => {
  const program = { enabled: 1, tier1_pct: 10, tier2_pct: 5, upgrade_split_pct: 0 };
  assert.deepEqual(computeCommissions({ baseCents: 10000, program, referrerId: 1, parentId: 2 }).map((l) => [l.affiliateId, l.tier, l.amountCents]), [[1, 1, 1000], [2, 2, 500]]);
  const split = computeCommissions({ baseCents: 10000, program: { ...program, upgrade_split_pct: 40 }, referrerId: 1, upgradeId: 3 });
  assert.deepEqual(split.map((l) => [l.affiliateId, l.role, l.amountCents]), [[3, 'upgrade', 400], [1, 'referrer', 600]]);
  assert.equal(split.reduce((s, l) => s + l.amountCents, 0), 1000, 'the split never creates or loses a cent');
  const odd = computeCommissions({ baseCents: 999, program: { enabled: 1, tier1_pct: 10, upgrade_split_pct: 50 }, referrerId: 1, upgradeId: 3 });
  assert.equal(odd.reduce((s, l) => s + l.amountCents, 0), 100);
  assert.deepEqual(computeCommissions({ baseCents: 10000, program: { enabled: 1, tier1_pct: null, tier2_pct: 0 }, referrerId: 1, parentId: 2 }), []);
  assert.deepEqual(computeCommissions({ baseCents: 10000, program: { enabled: 0, tier1_pct: 10 }, referrerId: 1 }), []);
  assert.deepEqual(computeCommissions({ baseCents: 0, program, referrerId: 1 }), []);
  assert.equal(computeCommissions({ baseCents: 10000, program: { ...program, upgrade_split_pct: 40 }, referrerId: 1, upgradeId: 1 }).length, 1, 'an affiliate cannot split with itself');
});

test('PKCE: S256 only, verifier shape enforced, wrong verifier fails', () => {
  const verifier = 'A'.repeat(43);
  const challenge = pkceChallenge(verifier);
  assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(pkceOk(verifier, challenge), true);
  assert.equal(pkceOk('B'.repeat(43), challenge), false);
  assert.equal(pkceOk('short', pkceChallenge('short')), false, 'a verifier under 43 characters is refused even when it hashes to the challenge');
  assert.equal(pkceOk(verifier, verifier), false, 'a plain challenge is not S256');
  assert.equal(pkceOk(undefined, challenge), false);
});

test('oauth scopes and redirects', () => {
  assert.deepEqual(parseScopes('write read'), ['read', 'write']);
  assert.deepEqual(parseScopes('', ['read']), ['read']);
  for (const bad of ['admin', 'read admin', 'billing', '*']) assert.throws(() => parseScopes(bad), (e) => e.status === 400, `${bad} must be refused`);
  assert.deepEqual(parseRedirects('https://app.example.com/cb\nhttps://app.example.com/cb\nhttp://localhost:8080/cb'), ['https://app.example.com/cb', 'http://localhost:8080/cb']);
  for (const bad of ['', 'http://app.example.com/cb', 'https://app.example.com/cb#frag', 'javascript:alert(1)']) assert.throws(() => parseRedirects(bad), (e) => e.status === 400, `${bad} must be refused`);
  assert.throws(() => parseRedirects(Array.from({ length: 6 }, (_, i) => `https://a.example.com/${i}`)), (e) => e.status === 400);
  assert.equal(redirectWith('https://app.example.com/cb?x=1', { code: 'c', state: 's' }), 'https://app.example.com/cb?x=1&code=c&state=s');
});

test('oauth bearer shape: only rho_<app>.<43 chars>, only on /api/v1', () => {
  const good = `Bearer rho_12.${'a'.repeat(43)}`;
  assert.equal(isOAuthHeader(good), true);
  assert.equal(isOAuthHeader('Bearer rh_abcdefghijklmnop'), false, 'an API key is not an OAuth token');
  assert.ok(ACCESS_RX.exec(good));
  for (const bad of [`Bearer rho_12.${'a'.repeat(42)}`, `Bearer rho_x.${'a'.repeat(43)}`, `Bearer rho_.${'a'.repeat(43)}`, `Bearer rho_12.${'a'.repeat(43)}x`]) assert.equal(ACCESS_RX.exec(bad), null, bad);
  assert.equal(oauthAllowed({ url: '/api/v1/projects?x=1' }), true);
  for (const url of ['/mcp', '/crm/contacts?format=json', '/api/ghl/webhook', '/settings/api-keys', '/api/v10/x', '/account/devices', '/api/v1x']) assert.equal(oauthAllowed({ url }), false, url);
  assert.deepEqual(metadata('https://x.test/').code_challenge_methods_supported, ['S256']);
  assert.ok(!metadata('https://x.test').scopes_supported.includes('admin'));
});

test('snapshot sections', () => {
  assert.deepEqual(parseSections('forms,pipelines'), ['pipelines', 'forms']);
  // Batch S and Batch T added social and ads to the default allow-list (src/agency/snapshots.js SECTIONS).
  // Dashboards stay off this list unless CRM_DASH_COPY is on at process start.
  assert.deepEqual(parseSections(''), ['pipelines', 'fields', 'templates', 'calendars', 'forms', 'workflows', 'social', 'ads']);
  throwsAgency(() => parseSections('contacts'), 400);
  throwsAgency(() => parseSections(['pipelines', 'payments']), 400);
});

test('workflow JSON: ids become names and back; people ids are dropped; secrets are blanked', () => {
  const names = {
    pipeline: new Map([[1, 'Sales']]), stage: new Map([[10, 'Sales/New'], [11, 'Sales/Won']]),
    form: new Map([[5, 'Contact us']]), calendar: new Map([[3, 'Estimates']]),
  };
  const def = {
    trigger: { type: 'pipeline_stage_changed', config: { pipeline_id: 1, stage_id: 10 } },
    steps: [
      { id: 'a', type: 'move_stage', config: { stage_id: 11, assignee_id: 99, user_id: 4 }, next: 'b' },
      { id: 'b', type: 'webhook', config: { url: 'https://hooks.example.com/x?token=SECRET123', headers: { Authorization: 'Bearer TOP', 'X-Note': 'hi' }, api_key: 'KEY' } },
      { id: 'c', type: 'book', config: { calendar_id: 3, form_id: 5, contact_id: 7, stage_id: 404 } },
    ],
  };
  const report = { redacted: 0, dropped: 0 };
  const out = exportWorkflowJson(def, names, report);
  const text = JSON.stringify(out);
  assert.equal(out.trigger.config.pipeline_id, '@pipeline:Sales');
  assert.equal(out.trigger.config.stage_id, '@stage:Sales/New');
  assert.equal(out.steps[0].config.assignee_id, null);
  assert.equal(out.steps[0].config.user_id, null);
  assert.equal(out.steps[0].id, 'a', 'step ids are not people ids');
  assert.equal(out.steps[2].config.contact_id, null);
  assert.equal(out.steps[2].config.stage_id, null, 'an id with no name is dropped, not copied');
  for (const secret of ['SECRET123', 'TOP', 'KEY']) assert.ok(!text.includes(secret), `${secret} must not survive the export`);
  assert.equal(out.steps[1].config.headers['X-Note'], 'hi');
  assert.ok(report.redacted >= 3 && report.dropped >= 4, JSON.stringify(report));

  const ids = { pipeline: new Map([['Sales', 100]]), stage: new Map([['Sales/New', 200], ['Sales/Won', 201]]), form: new Map(), calendar: new Map([['Estimates', 300]]) };
  const rep = { unresolved: 0 };
  const back = importWorkflowJson(out, ids, rep);
  assert.equal(back.trigger.config.pipeline_id, 100);
  assert.equal(back.trigger.config.stage_id, 200);
  assert.equal(back.steps[0].config.stage_id, 201);
  assert.equal(back.steps[2].config.calendar_id, 300);
  assert.equal(back.steps[2].config.form_id, null, 'a form that is not in the target is cleared');
  assert.equal(rep.unresolved, 1);
  assert.equal(importWorkflowJson('@stage:Nope/Gone', ids, { unresolved: 0 }), null);
  assert.equal(importWorkflowJson('plain text @stage:x', ids, { unresolved: 0 }), 'plain text @stage:x');
});

test('usage rounds half cents once, without binary price arithmetic', () => {
  assert.equal(priceUsage({costCents:50,rule:{markup_pct:'15.00'}}).chargeCents,58);
  assert.equal(priceUsage({costCents:9,units:'1.005',rule:{fixed_unit_cents:100}}).chargeCents,101);
  assert.equal(priceUsage({costCents:0,units:'12.345',rule:{fixed_unit_cents:100}}).chargeCents,1235);
  assert.throws(()=>priceUsage({costCents:1,units:'0.1234',rule:{fixed_unit_cents:100}}), {status:400});
});
