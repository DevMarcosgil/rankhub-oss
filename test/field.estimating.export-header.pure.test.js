import { test } from 'node:test';
import assert from 'node:assert/strict';
import { identity } from '../src/i18n.js';
import { fileURLToPath } from 'node:url';
import ejs from 'ejs';

const template = fileURLToPath(new URL('../views/partials/est-header.ejs', import.meta.url));
const base = '/field/estimate?project=12&id=8';
const href = (ext) => `/field/estimate/8${ext}?project=12`;
const x = {
  can_edit: true,
  pdf_url: href('.pdf'), xlsx_url: href('.xlsx'), xml_url: href('.xml'),
  packet_url: href('/packet.pdf'), gla_url: href('/gla.pdf'), gla: { total_sf: 540 },
};
const render = (opts = {}) => ejs.renderFile(template, { tr: identity,
  E: {
    est: { id: 8, name: 'Fixture Estimate', kind: 'structure', revision: 4, job_id: 3 },
    x, pid: 12, base, tab: 'estimate', locked: false, hm: false,
    hid: (action) => `<input type="hidden" name="action" value="${action}">`,
    ...opts,
  },
});
const beforeDetails = (html) => html.slice(0, html.indexOf('<details'));
const actionNames = (html) => [...html.matchAll(/name="action" value="([^"]+)"/g)].map(m => m[1]).sort();

test('audit gets the draft shortcut, and nonprimary outputs and interoperability limits sit in details', async () => {
  const html = await render();
  assert.match(beforeDetails(html), /class="btn" href="[^"]+&amp;tab=audit">Review audit/);
  assert.match(beforeDetails(html), /class="btn-ghost" href="[^"]+\.pdf\?project=12">Download PDF/);
  assert.match(beforeDetails(html), /href="\/field\/estimate\/8\/claim-packet\?project=12">Build insurance packet/);
  const match = html.match(/<details class="est-exports">([\s\S]+?)<\/details>/);
  const details = match?.[1] || '';
  assert.match(details, /RankHub reports/);
  assert.match(details, /Cotality Estimate 8\.6 rejected a test import/);
  assert.match(details, /does not carry the sketch drawing/);
  assert.match(details, /not Xactimate ESX or Cotality FML files/);
  assert.match(details, /aria-describedby="est-xml-limit">Download XML preview for Cotality/);
  assert.match(details, /id="est-xml-limit"/);
  for (const extension of ['.xlsx', '.xml', '/gla.pdf', '/packet.pdf']) {
    assert.ok(details.includes(`href="${href(extension)}"`));
    assert.ok(!beforeDetails(html).includes(href(extension)));
  }
  assert.ok(html.includes('/field/claim-totals?project=12&job=3'));
  assert.ok(html.includes('/field/trades?project=12'));
  assert.deepEqual(actionNames(html), ['create', 'delete', 'lock', 'rename']); // main also renders the Start-a-new-estimate form (action 'create')
});

test('locked copy prioritizes its PDF and keeps revision and unlock as independent existing actions', async () => {
  const html = await render({ locked: true });
  assert.match(beforeDetails(html), /class="btn" href="[^"]+\.pdf\?project=12">Download PDF/);
  assert.match(beforeDetails(html), /name="action" value="revision-create"/);
  assert.deepEqual(actionNames(html), ['create', 'revision-create', 'unlock']);
  assert.doesNotMatch(html, />Review audit</);
  assert.match(html, /Locked and read-only/);
});

test('audit elevates Lock and money-hidden roles only see nonfinancial reports', async () => {
  const audit = await render({ tab: 'audit' });
  assert.match(audit, /value="lock"><button class="btn" type="submit">Lock estimate/);
  assert.doesNotMatch(audit, />Review audit</);
  const hidden = await render({ hm: true, x: { ...x, can_edit: false, money_note: 'Amounts are hidden.' } });
  for (const ext of ['.pdf', '.xlsx', '.xml']) assert.ok(!hidden.includes(href(ext)));
  assert.doesNotMatch(hidden, /Build insurance packet/);
  assert.ok(hidden.includes(href('/packet.pdf')));
  assert.ok(hidden.includes(href('/gla.pdf')));
  assert.deepEqual(actionNames(hidden), []);
  assert.doesNotMatch(hidden, />Download XML preview for Cotality</);
  assert.match(hidden, /Amounts are hidden/);
});

test('does not show empty export details or a square-footage link with no measured area', async () => {
  const html = await render({ x: { can_edit: false, gla_url: href('/gla.pdf'), gla: { total_sf: 0 } } });
  assert.doesNotMatch(html, /More reports and exports|Square footage report/);
  assert.deepEqual(actionNames(html), []);
});
