// G-26 llms.txt honesty pass (2026-12-27): llms.txt stays everywhere it exists today,
// but it is never presented as a Google ranking lever. Google's own llms.txt guide
// (Jul 10, 2026): "Google Search itself doesn't use them." Every user-facing
// presentation of the file carries the label: Google Search does not use it; some
// other AI engines and browsing tools read it. Pure: injected fetch only, no DB.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { renderLlmsTxt } from '../src/marketing/render.js';
import * as qa from '../src/tools/quick-audit.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOTE_EN = 'Note: Google Search does not use llms.txt. Some other AI engines and browsing tools read it; it does not affect Google rankings.';
const NOTE_ES = 'Nota: Google Search no usa llms.txt. Algunos otros motores de IA y herramientas de navegación lo leen; no afecta el posicionamiento en Google.';

test('the product /llms.txt is kept and labels itself as a non-Google file', () => {
  const txt = renderLlmsTxt('https://verticalagent.app');
  assert.match(txt, /## Feature pages/, 'feature index kept');
  assert.match(txt, /## About this file/, 'about section present');
  assert.match(txt, /Google Search does not use llms\.txt/, 'honesty label present');
  assert.match(txt, /AI engines and browsing tools that read it/, 'kept for non-Google engines');
});

const LLMS = '# Test Roofing\n\n> Roof repair in central Kentucky.\n\n## Services\n\n- [Roof repair](https://shop.test/roof-repair): leaks and storm damage\n';
const PAGE = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<title>Roof Repair | Test Roofing</title>
<meta name="description" content="Roof repair across central Kentucky.">
<link rel="canonical" href="https://shop.test/roof-repair">
</head><body><main><h1>Roof repair</h1><p>${'Leaks, flashing and storm damage repaired by local crews. '.repeat(12)}</p>
<a href="/roof-repair">Roof repair</a></main></body></html>`;

function fakeFetch(routes) {
  return async (url, opts = {}) => {
    const r = routes[url];
    if (!r) return new Response('not found', { status: 404, headers: { 'content-type': 'text/plain' } });
    return new Response(opts.method === 'HEAD' ? null : r.body ?? '', { status: r.status || 200, headers: r.headers || { 'content-type': 'text/html; charset=utf-8' } });
  };
}

test('quick-audit llms_txt check explains Google does not use the file', async () => {
  const routes = {
    'https://shop.test/roof-repair': { body: PAGE },
    'https://shop.test/robots.txt': { body: 'User-agent: *\nAllow: /\n', headers: { 'content-type': 'text/plain' } },
    'https://shop.test/sitemap.xml': { body: '<?xml version="1.0"?><urlset><url><loc>https://shop.test/roof-repair</loc></url></urlset>', headers: { 'content-type': 'application/xml' } },
    'https://shop.test/llms.txt': { body: LLMS, headers: { 'content-type': 'text/plain' } },
  };
  const data = await qa.collect('https://shop.test/roof-repair', { fetchImpl: fakeFetch(routes), llms: true });
  const { checks } = qa.agentChecks(data);
  const by = Object.fromEntries(checks.map((c) => [c.id, c]));
  assert.equal(by.llms_txt.status, 'pass', 'well-formed llms.txt still passes');
  assert.match(by.llms_txt.why, /Google Search does not use it/, 'explanation carries the honesty label');
  assert.match(by.llms_txt.why, /other AI engines and browsing tools read it/, 'explanation keeps the file for non-Google engines');
});

test('the honesty note renders on the llms.txt presentation surfaces, ES paired', () => {
  for (const rel of ['views/partials/aiseo-nextgen-panels.ejs', 'views/tools/seo-field-2029.ejs', 'views/ros/page-grow-field-2029.ejs']) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(src.includes(NOTE_EN), `${rel} carries the honesty note`);
  }
  const es = fs.readFileSync(path.join(ROOT, 'src/i18n-es.js'), 'utf8');
  assert.ok(es.includes(NOTE_ES), 'i18n-es carries the Spanish pairing for the note');
});
