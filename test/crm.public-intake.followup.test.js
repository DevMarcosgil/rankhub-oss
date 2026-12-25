// Follow-ups on the public intake receiver: spreadsheet formula injection in attribution CSV,
// CR/LF in notification subjects, reporting.attribution counts, and http/https if a link is ever added.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dbAvailable, resetTables } from './helpers.js';
import { toCsv, parseCsv } from '../src/util/csv.js';
import { notificationSubject } from '../src/crm/notifications.js';
import { httpLink, intakeAsTouches, intakeChannelFields, sortTouches } from '../src/crm/intake-display.js';
import { channelOf } from '../src/crm/reporting.js';

const COLS = [
  { key: 'utm_source', label: 'UTM source' },
  { key: 'referrer', label: 'Referrer' },
  { key: 'landing', label: 'Landing page' },
];

test('attribution CSV prefixes values that start with = + - @ tab or CR', () => {
  const nasty = ['=cmd|\' /C calc\'!A0', '+cmd', '-cmd', '@SUM(A1)', '\t=1+1', '\r=1+1'];
  for (const value of nasty) {
    const csv = toCsv(COLS, [{ utm_source: value, referrer: value, landing: value }]);
    const data = parseCsv(csv)[1];
    assert.equal(data.length, 3);
    for (const raw of data) {
      assert.equal(/^[=+\-@\t\r\n]/.test(raw), false, JSON.stringify(value));
      assert.equal(raw.startsWith("'"), true, JSON.stringify(value));
    }
  }
});

test('notification subjects contain no CR or LF', () => {
  const subject = notificationSubject('New lead\r\n', 'Roof leak\r\nBcc: evil@example.com\rMore\n');
  assert.equal(/\r|\n/.test(subject), false);
  assert.equal(subject, '[New lead] Roof leak Bcc: evil@example.com More');
});

test('a referrer or landing link would allow only http and https', () => {
  assert.equal(httpLink('https://acmeroofing.example/roof'), 'https://acmeroofing.example/roof');
  assert.equal(httpLink('  http://example.com/x  '), 'http://example.com/x');
  assert.equal(httpLink('javascript:alert(1)'), null);
  assert.equal(httpLink('data:text/html,hi'), null);
  assert.equal(httpLink('//evil.example/phish'), null);
  assert.equal(httpLink('https://user:pass@example.com/phish'), null);
  assert.equal(httpLink('https://user@example.com/phish'), null);
  assert.equal(httpLink(''), null);
  const partial = readFileSync(new URL('../views/partials/intake-attribution.ejs', import.meta.url), 'utf8');
  assert.equal(partial.includes('<a'), false);
  assert.equal(partial.includes('httpLink'), false);
});

test('intake touches use the website-form cleaner', () => {
  const mixed = intakeAsTouches([{ contact_id: 1, id: 1, attribution: { soi_utm_source: 'Google', soi_utm_medium: 'CPC' } }])[0];
  const lower = intakeAsTouches([{ contact_id: 2, id: 2, attribution: { soi_utm_source: 'google', soi_utm_medium: 'cpc' } }])[0];
  assert.equal(channelOf(mixed), 'google / cpc');
  assert.equal(channelOf(mixed), channelOf(lower));
  const ref = intakeAsTouches([{ contact_id: 3, id: 3, attribution: { soi_referrer: 'https://www.google.com/search?q=roof+leak' } }])[0];
  assert.equal(ref.referrer_host, 'google.com');
  assert.equal(channelOf(ref), 'referral: google.com');
  assert.equal(channelOf(ref).includes('q='), false);
  for (const key of ['soi_gclid', 'soi_gbraid', 'soi_wbraid']) {
    const touch = intakeAsTouches([{ contact_id: 4, id: 4, attribution: { [key]: 'abc' } }])[0];
    assert.equal(channelOf(touch), 'google / cpc', key);
  }
  const named = intakeAsTouches([{ contact_id: 5, id: 5, attribution: { soi_utm_source: 'Bing', soi_gclid: 'abc' } }])[0];
  assert.equal(channelOf(named), 'bing');
  const bare = intakeAsTouches([{ contact_id: 6, id: 6, attribution: null }])[0];
  assert.equal(channelOf(bare), 'website form');
  assert.equal(intakeChannelFields({ soi_utm_source: 'Google' }).utm_source, 'google');
});

test('merged touches sort by time, so an older website lead stays first', () => {
  const ordered = sortTouches([
    { id: 1, created_at: '2026-10-01T00:00:00.000Z', utm_source: 'bing', touch_source: 'native' },
    { id: 9, created_at: '2026-07-01T00:00:00.000Z', utm_source: 'google', utm_medium: 'cpc', touch_source: 'website' },
  ]);
  assert.deepEqual(ordered.map((row) => row.utm_source), ['google', 'bing']);
  const tie = sortTouches([
    { id: 1, created_at: '2026-08-01T00:00:00.000Z', utm_source: 'google', touch_source: 'website' },
    { id: 99, created_at: '2026-08-01T00:00:00.000Z', utm_source: 'bing', touch_source: 'native' },
  ]);
  assert.deepEqual(tie.map((row) => row.utm_source), ['bing', 'google'], 'a native form comes first when the time is the same, even if its id is higher');
});

test('a native form with a click id and no utm source fills google / cpc', () => {
  const src = readFileSync(new URL('../views/public/crm-form.ejs', import.meta.url), 'utf8');
  const start = src.indexOf('function applyClickUtm');
  const end = src.indexOf('try { applyClickUtm');
  assert.ok(start > 0 && end > start);
  const applyClickUtm = new Function(`${src.slice(start, end)} return applyClickUtm;`)();
  const blank = () => ({ utm_source: { value: '' }, utm_medium: { value: '' }, utm_campaign: { value: '' }, referrer: { value: '' } });
  for (const key of ['gclid', 'gbraid', 'wbraid']) {
    const elements = blank();
    applyClickUtm({ elements }, `?${key}=abc`);
    assert.equal(elements.utm_source.value, 'google', key);
    assert.equal(elements.utm_medium.value, 'cpc', key);
  }
  const named = blank();
  applyClickUtm({ elements: named }, '?utm_source=bing&utm_medium=email&gclid=abc');
  assert.equal(named.utm_source.value, 'bing');
  assert.equal(named.utm_medium.value, 'email');
});

const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const reporting = await import('../src/crm/reporting.js');

before(async () => { if (ok) await resetTables(); });
after(async () => { if (ok) await closePool(); });

test('reporting.attribution counts a public intake lead', { skip: !ok }, async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'intake-attr@example.com', password: 'longenough123', workspaceName: 'Intake attr' });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'attr.example'])).insertId);
  const other = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Other', 'other-attr.example'])).insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner' };
  const contact = async (name) => Number((await q('INSERT INTO crm_contacts (workspace_id, project_id, name, source) VALUES (?,?,?,?)', [workspaceId, projectId, name, 'form'])).insertId);
  const google = await contact('Google lead');
  const both = await contact('Both');
  const dry = await contact('Dry');
  const click = await contact('Click only');
  const mixed = await contact('Mixed case');
  const searched = await contact('Search referrer');
  const older = await contact('Older website lead');
  const bare = await contact('No attribution');
  await q('INSERT INTO crm_submissions (form_id, workspace_id, project_id, request_key, payload_hash, contact_id, opportunity_id, utm_source, created_at) VALUES (?,?,?,?,?,?,NULL,?,?)', [1, workspaceId, projectId, '11111111-1111-1111-1111-111111111111', 'cd'.repeat(32), both, 'bing', '2026-08-01 00:00:00.000']);
  await q('INSERT INTO crm_submissions (form_id, workspace_id, project_id, request_key, payload_hash, contact_id, opportunity_id, utm_source, created_at) VALUES (?,?,?,?,?,?,NULL,?,?)', [1, workspaceId, projectId, '22222222-2222-2222-2222-222222222222', 'ef'.repeat(32), older, 'bing', '2026-10-01 00:00:00.000']);
  const lead = async (key, contactId, project, attribution, dryRun = 0, at = null) => {
    await q(`INSERT INTO public_intake_leads (workspace_id, project_id, idempotency_key, body_hash, public_lead_id, site, contact_id, dry_run, attribution, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,COALESCE(?, CURRENT_TIMESTAMP(3)))`, [workspaceId, project, key, 'ab'.repeat(32), key, 'acmeroofing.example', contactId, dryRun, attribution, at]);
  };
  const attr = JSON.stringify({ soi_utm_source: 'google', soi_utm_medium: 'cpc', soi_referrer: 'https://google.example/a', soi_landing_page: 'https://acmeroofing.example/roof' });
  await lead('idem-google', google, projectId, attr);
  await lead('idem-both', both, projectId, attr, 0, '2026-09-01 00:00:00.000');
  await lead('idem-dry', dry, projectId, attr, 1);
  await lead('idem-other', google, other, attr);
  await lead('idem-click', click, projectId, JSON.stringify({ soi_gclid: 'abc' }));
  await lead('idem-mixed', mixed, projectId, JSON.stringify({ soi_utm_source: 'Google', soi_utm_medium: 'CPC' }));
  await lead('idem-search', searched, projectId, JSON.stringify({ soi_referrer: 'https://www.google.com/search?q=roof+leak' }));
  await lead('idem-older', older, projectId, attr, 0, '2026-07-01 00:00:00.000');
  await lead('idem-bare', bare, projectId, null);
  const first = await reporting.attribution(scope, '6m', 'first');
  const latest = await reporting.attribution(scope, '6m', 'latest');
  const by = (rows, channel) => rows.find((r) => r.channel === channel)?.leads || 0;
  assert.equal(first.rows.some((r) => r.channel === 'Google / CPC' || r.channel.includes('q=')), false);
  assert.equal(by(first.rows, 'google / cpc'), 4, 'lowercase, mixed case, a click id, and the older website lead');
  assert.equal(by(first.rows, 'bing'), 1, 'the later website lead does not take first from the earlier form');
  assert.equal(by(latest.rows, 'google / cpc'), 4, 'the later website lead becomes the latest touch');
  assert.equal(by(latest.rows, 'bing'), 1, 'the newer native form is latest when the website lead is older');
  assert.equal(by(first.rows, 'referral: google.com'), 1, 'a search URL counts as its host');
  assert.equal(by(first.rows, 'website form'), 1, 'a website lead with no attribution is not form (no form)');
  assert.equal(by(first.rows, 'form (no form)'), 1, 'a dry run does not supply a channel');
});

test('utm widget counts contacts and won deals across native forms and website leads', { skip: !ok }, async () => {
  const { buildW71 } = await import('../src/crm/dashboard-w71-widgets.js');
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'utm-widget@example.com', password: 'longenough123', workspaceName: 'UTM widget' });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'utm-widget.example'])).insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner' };
  const contact = async (name) => Number((await q('INSERT INTO crm_contacts (workspace_id, project_id, name, source) VALUES (?,?,?,?)', [workspaceId, projectId, name, 'form'])).insertId);
  const a = await contact('Ann');
  const b = await contact('Bea');
  const pipe = Number((await q('INSERT INTO crm_pipelines (workspace_id, project_id, name) VALUES (?,?,?)', [workspaceId, projectId, 'Sales'])).insertId);
  const stage = Number((await q('INSERT INTO crm_stages (workspace_id, pipeline_id, name, position) VALUES (?,?,?,?)', [workspaceId, pipe, 'Won', 0])).insertId);
  const won = async (contactId, title) => {
    await q("INSERT INTO crm_opportunities (workspace_id, project_id, contact_id, stage_id, title, status) VALUES (?,?,?,?,?,'won')", [workspaceId, projectId, contactId, stage, title]);
  };
  await q('INSERT INTO crm_submissions (form_id, workspace_id, project_id, request_key, payload_hash, contact_id, opportunity_id, utm_source) VALUES (?,?,?,?,?,?,NULL,?)', [1, workspaceId, projectId, '33333333-3333-3333-3333-333333333333', 'ab'.repeat(32), a, 'google']);
  const lead = async (key, contactId, source) => {
    await q(`INSERT INTO public_intake_leads (workspace_id, project_id, idempotency_key, body_hash, public_lead_id, site, contact_id, dry_run, attribution)
      VALUES (?,?,?,?,?,?,?,0,?)`, [workspaceId, projectId, key, 'cd'.repeat(32), key, 'acmeroofing.example', contactId, JSON.stringify({ soi_utm_source: source })]);
  };
  await lead('idem-ann', a, 'Google');
  await lead('idem-bea', b, 'GOOGLE');
  await won(a, 'Ann won');
  await won(b, 'Bea won');
  const built = await buildW71('utm_attribution', { scope, win: { from: new Date('2020-01-01T00:00:00Z'), to: null }, utmGroup: 'utm_source' });
  const row = built.tables[0].rows.find((r) => r.grp === 'google');
  assert.ok(row);
  assert.equal(row.submissions, 3);
  assert.equal(row.contacts, 2);
  assert.equal(row.won, 2);
});
