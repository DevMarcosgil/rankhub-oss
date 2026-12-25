// test/field.estimator-embed-kit.pure.test.js - RX-w7-05, no database. The pasted link -> token rule, the snippet attributes, and the
// view (a sandboxed, referrer-policy iframe preview; every value escaped).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ejs from 'ejs';
import { load } from 'cheerio';
import { identity } from '../src/i18n.js';

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'mysql://root:rankhub@127.0.0.1:3307/rankhub_test';
process.env.NODE_ENV = 'test';
const K = await import('../src/field/estimator-embed-kit.js');
const { iframeSnippet, scriptSnippet, SANDBOX } = await import('../src/field/estimator-embed.js');
const { newUrlToken } = await import('../src/util/token-hash.js');
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('tokenFromLink reads a full link, an embed link, a path or the bare token, and nothing else', () => {
  const t = newUrlToken();
  assert.equal(K.tokenFromLink(`https://ops.example.com/estimate/${t}`), t);
  assert.equal(K.tokenFromLink(`https://ops.example.com/estimate/${t}/embed`), t);
  assert.equal(K.tokenFromLink(`  /estimate/${t}?x=1 `), t);
  assert.equal(K.tokenFromLink(t), t);
  for (const bad of ['', null, undefined, 'https://ops.example.com/estimate/short', `https://x.example/other/${t}`, `${t}extra`, t.slice(1), 'x'.repeat(700)]) assert.equal(K.tokenFromLink(bad), null, String(bad).slice(0, 30));
});

test('the iframe snippet sets sandbox and referrerpolicy, and points at the embed route of the given origin only', () => {
  const t = newUrlToken();
  const s = iframeSnippet('https://ops.example.com', t);
  assert.match(s, new RegExp(`sandbox="${SANDBOX}"`));
  assert.match(s, /referrerpolicy="no-referrer"/);
  assert.ok(s.includes(`src="https://ops.example.com/estimate/${t}/embed"`));
  assert.doesNotMatch(SANDBOX, /allow-top-navigation/);
  assert.match(scriptSnippet('https://ops.example.com', t), /widgets\/estimate\.js/);
});

test('the page view: a sandboxed preview iframe with a referrer policy, values escaped, no token in the link list', () => {
  const v = read('views/tools/field-estimator-embed.ejs');
  assert.match(v, /<iframe src="<%= x\.kit\.preview_path %>"/);
  assert.match(v, /sandbox="<%= x\.kit\.sandbox %>"/);
  // Inspect HTML attributes after EJS evaluates the translated title; its %> is not a tag boundary.
  const preview = v.match(/<iframe\b[\s\S]*?<\/iframe>/)?.[0];
  assert.ok(preview, 'the view renders a preview iframe');
  const previewPath = '/estimate/preview/embed?name=" onload="alert(1)';
  const $ = load(ejs.render(preview, { x: { kit: { preview_path: previewPath, sandbox: SANDBOX } }, tr: identity }));
  const frame = $('iframe');
  assert.equal(frame.length, 1);
  assert.equal(frame.attr('src'), previewPath, 'the exact preview URL stays in one escaped attribute');
  assert.equal(frame.attr('onload'), undefined, 'hostile attribute text cannot become an event handler');
  assert.equal(frame.attr('sandbox'), SANDBOX);
  assert.equal(frame.attr('referrerpolicy'), 'no-referrer');
  assert.doesNotMatch(v, /<%-\s*x\.kit/, 'kit values are escaped, never raw');
  assert.doesNotMatch(v, /<%-\s*l\./, 'link names are escaped');
  assert.match(v, /<%= tr\('ends in'\) %> <%= l\.token_hint %>/);
  assert.match(read('src/field/estimator-embed-kit.js'), /workspace_id=\? AND project_id=\?/, 'the link is looked up inside the workspace and project');
});
