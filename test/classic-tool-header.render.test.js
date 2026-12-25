import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import ejs from 'ejs';
import { identity as tr } from '../src/i18n.js';
import { load } from 'cheerio';

const views = path.resolve(import.meta.dirname, '../views/partials');
const render = async (file, overrides = {}) => load(await ejs.renderFile(path.join(views, file), {
  tr,
  tool: { slug: 'example', title: 'Example', blurb: 'Example report', inputs: [] },
  toolkit: { key: 'seo', title: 'SEO' },
  toolPath: (key, slug) => `/${key}/${slug}`,
  auth: { user: { role: 'owner' }, workspace: { plan: 'internal' } },
  vm: { state: 'ok' }, input: { range: '6m' }, query: {}, project: { id: 3, name: 'Workspace project' },
  icon: () => '', libView: 'classic', ...overrides,
}));

test('Classic header shows a read-only filter even when the tool declares no standard inputs', async () => {
  const html = await render('page-head.ejs', { vm: { headMethod: 'get', headFields: [
    { name: 'pipeline', label: 'Pipeline', type: 'select', value: 'all', options: [{ label: 'All pipelines', value: 'all' }] },
    { name: 'd', type: 'hidden', value: 9 },
  ] } });
  const controls = html('form.controls');
  assert.equal(controls.attr('method'), 'get');
  assert.equal(controls.find('[name=project]').val(), '3');
  assert.equal(controls.find('[name=d]').val(), '9');
  assert.equal(controls.find('[name=pipeline]').val(), 'all');
  assert.equal(controls.find('[name=run]').length, 0);
  assert.equal(controls.find('button[type=submit]').text(), 'Apply filters');
});

test('Classic tool controls offer four competitors and an accessible Trend group', async () => {
  const html = await render('page-head.ejs', {
    tool: { slug: 'domain-overview', title: 'Domain overview', blurb: 'Domain metrics', inputs: ['competitors', 'range'] },
    input: { competitors: ['rival.example'], range: '6m' },
  });
  assert.equal(html('form.controls').attr('method'), 'post');
  assert.equal(html('form.controls [name=run]').val(), '1');
  assert.equal(html('form.controls [name=competitors]').length, 4);
  assert.equal(html('fieldset.trend-control legend').text(), 'Trend');
  assert.equal(html('fieldset.trend-control input:checked').val(), '6m');
  assert.equal(html('label label').length, 0);
});

test('Classic tool options preserve repeated filter values and link to the tool schema', async () => {
  const html = await render('page-head.ejs', {
    query: { tag: ['alpha', 'beta'], project: 2, run: '1', action: 'check', format: 'html' },
  });
  const options = html('.classic-page-options');
  assert.equal(options.find('a[href="/api/v1/tools/seo/example/schema"]').text(), 'Tool input schema');
  const exportLink = options.find('a[href*="format=pdf"]').attr('href');
  const exportQs = new URL(exportLink, 'https://rankhub.example').searchParams;
  assert.deepEqual(exportQs.getAll('tag'), ['alpha', 'beta']);
  assert.equal(exportQs.get('project'), '3');
  assert.equal(exportQs.has('run'), false);
  assert.equal(exportQs.has('action'), false);
});

test('Classic error states lead to the tool list and workspace home', async () => {
  const html = await render('state.ejs', { vm: { state: 'error', heading: 'Missing record' } });
  assert.equal(html('strong').text().trim(), 'Missing record');
  assert.deepEqual(html('.actions a').map((_, link) => html(link).attr('href')).get(), ['/seo', '/overview']);
});
