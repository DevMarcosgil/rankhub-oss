// Public-intake free text is stored decoded. Every view that prints it must escape it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import ejs from 'ejs';
import { identity as tr } from '../src/i18n.js';
import fs from 'node:fs';
import path from 'node:path';
import { attributionFields } from '../src/crm/intake-display.js';
import { noteHtml } from '../src/crm/contact-rules.js';
import { notificationEmailHtml } from '../src/crm/notifications.js';
import { toCsv } from '../src/util/csv.js';

const UTM = '<script>alert(1)</script>';
const REF = '"><img src=x onerror=alert(1)>';
const fields = attributionFields({
  soi_utm_source: UTM,
  soi_referrer: REF,
  soi_landing_page: '/contact/?q=<script>',
  soi_gclid: 'click<script>',
});

const root = path.resolve('views');
const render = (file, locals) => ejs.renderFile(path.join(root, file), { tr, ...locals }, { views: [root] });
const rawTag = (html) => html.includes('<script') || html.includes('<img');
const escapedRef = (html) => html.includes('&lt;img src=x onerror=alert(1)&gt;') && (html.includes('&#34;&gt;') || html.includes('&quot;&gt;'));

test('the shared attribution partial escapes utm source and referrer', async () => {
  const html = await render('partials/intake-attribution.ejs', { fields });
  assert.match(html, /data-field="utm_source"/);
  assert.match(html, /data-field="referrer"/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.equal(escapedRef(html), true);
  assert.equal(rawTag(html), false);
});

test('the lead list, lead detail and contact detail include that partial with escaped values', async () => {
  const partial = await render('partials/intake-attribution.ejs', { fields });
  for (const file of ['views/tools/crm-pipelines.ejs', 'views/tools/crm-deal.ejs', 'views/tools/crm-contacts.ejs']) {
    const src = fs.readFileSync(file, 'utf8');
    assert.match(src, /partials\/intake-attribution\.ejs/, file);
    assert.equal(src.includes('<%- d.intakeFields') || src.includes('<%- x.intakeFields') || src.includes('<%- fields'), false, file);
  }
  assert.equal(rawTag(partial), false);
});

test('the report table, the notification page and the note renderer escape the same strings', async () => {
  const html = await render('partials/tables.ejs', {
    vm: { tables: [{ title: 'Leads by channel', columns: [{ key: 'channel', label: 'Channel' }, { key: 'referrer', label: 'Referrer' }], rows: [{ channel: UTM, referrer: REF }], rowActions: false }] },
    printMode: true,
    toolkit: { key: 'crm' },
    tool: { slug: 'attribution', title: 'Attribution' },
    query: {},
    input: {},
    fmt: (v) => String(v ?? ''),
    icon: () => '',
    toolPath: (a, b) => `/${a}/${b}`,
  });
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.equal(escapedRef(html), true);
  assert.equal(rawTag(html), false);

  const note = noteHtml(`Came from ${UTM} via ${REF}`);
  assert.match(note.html, /&lt;script&gt;/);
  assert.match(note.html, /&lt;img/);
  assert.equal(note.html.includes('<script') || note.html.includes('<img'), false);

  const notice = await render('crm/notifications.ejs', {
    vm: { flash: '', extra: { unread: 0, filter: 'all', labels: { lead_new: 'New lead' }, prefs: [], smtp: false, items: [{ id: 1, created_at: '2026-11-10', kind: 'lead_new', title: UTM, body: REF, project_name: 'Roof', read_at: '2026-11-10', url: '' }] } },
    project: { id: 1 },
    tool: { title: 'Notifications', slug: 'notifications' },
    auth: { user: { email: 'ops@example.com' }, workspace: {} },
    fmt: (v) => String(v ?? ''),
    fmtLocal: (v) => String(v ?? ''),
    plainPrices: (s) => s,
    publicPage: true,
  });
  assert.match(notice, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.equal(escapedRef(notice), true);
  assert.equal(rawTag(notice), false);
});

test('the CSV export and the email HTML escape or keep the text from becoming markup', () => {
  const csv = toCsv([{ key: 'utm_source', label: 'UTM source' }, { key: 'referrer', label: 'Referrer' }], [{ utm_source: UTM, referrer: REF }]);
  assert.match(csv, /<script>alert\(1\)<\/script>/);
  assert.equal(csv.includes('<td'), false);
  const note = notificationEmailHtml(UTM, REF);
  for (const html of [note]) {
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.equal(escapedRef(html), true);
    assert.equal(rawTag(html), false);
  }
});
