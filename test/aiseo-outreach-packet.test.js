import assert from 'node:assert/strict';
import { test } from 'node:test';
import ejs from 'ejs';
import { identity as tr } from '../src/i18n.js';
import { fileURLToPath } from 'node:url';
import { OUTREACH_PACKETS, prepareOutreachPacket } from '../src/seo/aiseo-outreach-packet.js';

const input = {
  outreachKind: 'data-story', outreachTopic: 'Spring storm cleanup', outreachTarget: 'Town News',
  outreachTargetUrl: 'https://news.example.org/local', outreachSourceUrl: 'https://roof.example.com/methodology',
  outreachObservedOn: '2026-11-20', outreachEvidence: 'The published dataset covers April through June.',
  outreachDetail: 'The data includes completed jobs only and excludes open estimates.', outreachReviewed: '1',
};
const prepare = (overrides = {}) => prepareOutreachPacket({ fields: { ...input, ...overrides }, projectName: 'Roof Team', now: '2026-11-30' });
const view = name => fileURLToPath(new URL(`../views/partials/${name}.ejs`, import.meta.url));

test('provides a working packet for every assigned row and requires its reviewed source', () => {
  assert.deepEqual([...new Set(OUTREACH_PACKETS.map(({ row }) => row))], [113, 115, 116, 117, 118, 119, 120, 121, 122, 123, 124, 125, 126, 127]);
  for (const packet of OUTREACH_PACKETS) {
    const fields = { outreachKind: packet.key, outreachApproved: '1', outreachDeadline: '2026-12-04',
      outreachCitation: 'https://citation.example.org/observations/11', outreachBrokenUrl: 'https://archive.example.org/moved', outreachBrokenStatus: '410' };
    const result = prepare(fields);
    assert.equal(result.status, 'outreach-draft', packet.key);
    assert.match(result.draft, /Spring storm cleanup/, packet.key);
    assert.match(result.draft, /https:\/\/roof\.example\.com\/methodology/);
    assert.equal(prepare({ ...fields, outreachReviewed: '' }).draft, '');
    assert.equal(prepare({ ...fields, outreachSourceUrl: '' }).draft, '');
  }
});

test('drafts the data-story pitch from supplied facts and preserves the limitations', () => {
  const { draft, checklist } = prepare();
  assert.match(draft, /Subject: Local story idea: Spring storm cleanup/);
  assert.match(draft, /The data includes completed jobs only and excludes open estimates/);
  assert.match(draft, /Would this fit your local coverage/);
  assert.match(checklist, /2026-11-20/);
  assert.match(checklist, /https:\/\/news\.example\.org\/local/);
  assert.doesNotMatch(draft, /\$|\b\d+%|sponsored|best roofer/i);
});

test('holds commitments and endorsements pending explicit approval', () => {
  for (const outreachKind of ['data-license', 'scholarship', 'supplier', 'partner', 'original-study', 'charity']) {
    const result = prepare({ outreachKind });
    assert.equal(result.status, 'outreach-gaps');
    assert.equal(result.draft, '');
    assert.ok(result.issues.some(issue => /approv|permission/i.test(issue)));
  }
});

test('never drafts expired applications, unconfirmed broken links or URLs with embedded credentials', () => {
  assert.equal(prepare({ outreachKind: 'award', outreachDeadline: '2026-11-29' }).draft, '');
  assert.equal(prepare({ outreachKind: 'journalist', outreachDeadline: '2026-11-31' }).draft, '');
  assert.equal(prepare({ outreachKind: 'broken-link', outreachCitation: 'https://citation.example.org/record',
    outreachBrokenUrl: 'https://archive.example.org/moved', outreachBrokenStatus: '503' }).draft, '');
  assert.equal(prepare({ outreachKind: 'resource-page', outreachCitation: '' }).draft, '');
  assert.equal(prepare({ outreachTargetUrl: 'https://operator:secret@news.example.org/local' }).draft, '');
  assert.equal(prepare({ outreachSourceUrl: 'javascript:alert(1)' }).draft, '');
  assert.equal(prepare({ outreachObservedOn: '2026-12-01' }).draft, '');
});

test('uses ready-for-review wording and escapes the source, target and draft in the browser', async () => {
  const fields = { ...input, outreachKind: 'broken-link', outreachTopic: '</textarea><em>Test</em>' };
  const form = await ejs.renderFile(view('aiseo-outreach-form'), { tr, fields, packets: OUTREACH_PACKETS });
  const chooser = await ejs.renderFile(view('aiseo-outreach-form'), { tr, fields, packets: OUTREACH_PACKETS, part: 'chooser', project: { id: 12 } });
  assert.match(chooser, /method="get" action="\/seo\/ai-evidence-workbench"/);
  assert.match(chooser, /name="project" value="12"/);
  assert.match(chooser, /value="broken-link" selected/);
  assert.doesNotMatch(form, /<button|<form/);
  assert.match(form, /name="outreachBrokenStatus"/);
  assert.match(form, /&lt;\/textarea&gt;&lt;em&gt;Test&lt;\/em&gt;/);
  const result = prepare({ outreachTopic: fields.outreachTopic });
  const html = await ejs.renderFile(view('aiseo-outreach-result'), { tr, result });
  assert.match(html, /&lt;\/textarea&gt;&lt;em&gt;Test&lt;\/em&gt;/);
  assert.doesNotMatch(html, /<em>Test<\/em>|<button|mailto:/);
  const held = await ejs.renderFile(view('aiseo-outreach-result'), { tr, result: prepare({ outreachReviewed: '' }) });
  assert.match(held, /Confirm you reviewed/);
  assert.doesNotMatch(held, /<textarea/);
});
