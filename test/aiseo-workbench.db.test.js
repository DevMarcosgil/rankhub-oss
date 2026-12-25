import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { dbAvailable, resetTables } from './helpers.js';
import { tenant, guardFetch } from './r13-seo.fixture.js';
import { buildApp } from '../src/app.js';
import { closePool } from '../src/db.js';

let app;
let outbound;
before(async () => {
  assert.ok(await dbAvailable(), 'a private test database is required');
  await resetTables();
  outbound = guardFetch();
  app = await buildApp({ logger:false });
});
after(async () => {
  await app?.close();
  outbound?.restore();
  await closePool();
});

test('signed-in project owner can navigate and submit the evidence tools as HTML forms', async () => {
  const t = await tenant(app, 'aiseo-fixture@example.com', {name:'Example Roofing', domain:'example.com'});
  const url = tab => '/seo/ai-evidence-workbench?project=' + t.projectId + '&tab=' + tab;
  for (const [tab, marker] of [
    ['price', /Estimate rows/], ['citation', /Earlier check/], ['coverage', /Classic organic rank/],
    ['questions', /Approved excerpts/], ['proof', /Approved job cases/], ['source-report', /Report type/],
    ['guides', /Guide type/], ['discovery', /Voice assistant test panel/], ['reputation', /Observed reviews/],
    ['outreach', /Choose packet/], ['owned', /Page evidence and intake/],
  ]) {
    const page = await t.b.get(url(tab));
    assert.equal(page.statusCode, 200, tab);
    assert.match(page.body, marker);
    assert.match(page.body, /Example Roofing/);
  }
  const post = (tab, fields) => t.b.post(url(tab), new URLSearchParams({action:'analyze', tab, ...fields}).toString(),
    { 'content-type':'application/x-www-form-urlencoded' });
  const price = await post('price', {
    city:'Example city', service:'Flashing repair', start:'2025-11-01', end:'2025-11-30', unit:'job',
    source:'Synthetic estimate sample', reviewed:'1', quantity:'2',
    observations:[1,2,3,4,5].map(i => ['test-reference-' + i,'2025-11-01', i * 10000, 1].join('\t')).join('\n'),
  });
  assert.equal(price.statusCode, 200);
  assert.match(price.body, /Estimate evidence ready/);
  assert.match(price.body, /\$600\.00/);
  assert.doesNotMatch(price.body, /test-reference-/);
  const discovery = await post('discovery', {
    market:'Test city', quarter:'2025-Q4', voiceDate:'2025-11-05', voiceDevices:'Sample devices',
    voiceEvidence:'Approved test observation', voice_0_prompt:'Who repairs leaking roofs?', voice_0_siri:'Example Roofing',
  });
  assert.equal(discovery.statusCode, 200);
  assert.match(discovery.body, /Copy the observations/);
  const chooser = await t.b.get(url('outreach') + '&outreachKind=credential');
  assert.equal(chooser.statusCode, 200);
  assert.match(chooser.body, /name="outreachKind" value="credential"/);
  assert.deepEqual(outbound.calls, []);
});
