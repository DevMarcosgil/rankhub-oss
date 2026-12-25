import assert from 'node:assert/strict';
import { test } from 'node:test';
import ejs from 'ejs';
import { identity as tr } from '../src/i18n.js';
import { prepareContentProvenance } from '../src/seo/aiseo-content-provenance.js';
import { aiseoWorkbench } from '../src/tools/aiseo-workbench.js';

const project = {id: 12, name: 'Example Roof Site', domain: 'example.com'};
const fields = {
  pageUrl: 'https://www.example.com/roof-leak-guide',
  author: 'María Ríos',
  authorSource: 'Editorial contributor record 24',
  publishedOn: '2025-04-15',
  dateSource: 'CMS publication and revisions log',
  reviewed: '1',
};
const review = (overrides = {}, other = {}) => prepareContentProvenance({
  fields: {...fields, ...overrides}, domain: project.domain, now: '2025-07-01', ...other,
});
const get = (projectOverride = project) =>
  aiseoWorkbench({project: projectOverride, req: {method: 'GET', query: {tab: 'provenance'}}});
const post = (overrides = {}, projectOverride = project) =>
  aiseoWorkbench({project: projectOverride, req: {method: 'POST',
    body: {tab: 'provenance', action: 'analyze', ...fields, ...overrides}, query: {}}});
const show = (vm, active = project) => ejs.renderFile('views/tools/aiseo-workbench.ejs', {tr, vm, project: active});

test('uses an exact real name and date without inventing a credential or revision', () => {
  const result = review();
  assert.equal(result.status, 'provenance-draft');
  assert.equal(result.draft, 'Written by María Ríos\nPublished 2025-04-15');
  assert.match(result.checklist, /Editorial contributor record 24/);
  assert.doesNotMatch(result.draft, /record 24|credential|revised/i);
});

test('core attribution requires both records and an operator review confirmation', () => {
  for (const key of ['author', 'authorSource', 'dateSource', 'reviewed']) {
    const result = review({[key]: ''});
    assert.equal(result.status, 'provenance-gaps', key);
    assert.equal(result.draft, '', key);
    assert.equal(result.checklist, '', key);
    assert.match(result.nextAction, /original author and publication records/);
  }
});

test('shows dated substantive revisions and sourced, optional credentials only', () => {
  const result = review({revisedOn: '2025-06-01', changeNote: 'Corrected scope of the flashing repair',
    credential: 'Fictional verified credential', credentialSource: 'Issuer reference supplied by tester'});
  assert.equal(result.status, 'provenance-draft');
  assert.match(result.draft, /Revised 2025-06-01\nRelevant credential: Fictional verified credential/);
  assert.doesNotMatch(result.draft, /Corrected scope|Issuer reference/);
  assert.match(result.checklist, /Corrected scope of the flashing repair/);
  assert.match(result.checklist, /Issuer reference supplied by tester/);
  assert.match(result.method, /does not fetch, verify credentials or C2PA signatures/);
});

test('does not carry unsupported optional claims into public draft', () => {
  for (const change of [
    {revisedOn: '2025-02-28', changeNote: 'Before original'},
    {revisedOn: '2025-07-02', changeNote: 'Future edit'},
    {revisedOn: '2025-05-01'},
    {revisedOn: '2025-05-32', changeNote: 'Bad calendar date'},
  ]) {
    const result = review({...change, credential: 'Unverified claim'});
    assert.equal(result.status, 'provenance-gaps');
    assert.equal(result.issues.length, 2);
    assert.doesNotMatch(result.draft, /Revised|Unverified claim/);
  }
});

test('rejects future or impossible publication dates', () => {
  for (const day of ['2025-07-02', '2025-02-29', '0000-01-01', '2025-3-1', 'not a date']) {
    assert.equal(review({publishedOn: day}).draft, '', day);
  }
});

test('keeps reviews on their selected project without accepting link tricks', () => {
  for (const url of ['https://other.example.org/page', 'https://example.com.other.org/page',
    'https://example.com@other.org/page', 'https://user@example.com/page', 'https://example.com:999/page',
    'https://example.com/page?secret=x', 'https://example.com/page#section',
    'https://example.com\\other.org/page', 'https://example.com/path%x1',
    'javascript:alert(1)', '//example.com/page']) {
    assert.equal(review({pageUrl: url}).draft, '', url);
  }
});

test('rendered workbench shows the project and escapes both draft and evidence text', async () => {
  const html = await show(await post({author: 'A "</textarea><em>Jon</em>"',
    authorSource: 'Record <img src="x">'}));
  assert.match(html, /Attribution draft ready/);
  assert.match(html, /aria-current="page" class="active">Content provenance/);
  assert.match(html, /project=12/);
  assert.match(html, /Written by A &#34;&lt;\/textarea&gt;&lt;em&gt;Jon&lt;\/em&gt;&#34;/);
  assert.match(html, /Record &lt;img src=&#34;x&#34;&gt;/);
  assert.doesNotMatch(html, /<em>Jon<\/em>|Record <img/);
  assert.match(html, /cannot verify a signature/);
});

test('GET has no result and POST cannot create a result with no project', async () => {
  const vm = await get();
  assert.equal(vm.extra.result, null);
  assert.match(await show(vm), /Real author’s displayed name/);
  const noProject = await post({}, null);
  assert.equal(noProject.extra.result, null);
  assert.match(await show(noProject, null), /Select a project/);
});

test('rejects overlong and invalid-shaped author input at the review boundary', async () => {
  assert.equal(review({author: 'x'.repeat(121)}).draft, '');
  assert.equal(review({author: 'a\u202eb'}).draft, '');
  assert.equal((await post({author: ['different', 'person']})).extra.result, null);
  assert.equal((await post({pageUrl: 'x'.repeat(4001)})).extra.result, null);
});
