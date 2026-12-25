// test/lead-builder.flag.pure.test.js — LEAD_BUILDER flag discipline
// (pure: reads the IA catalog only; the "on" case runs in a child
// process because config is read at import time). Written failing-first
// with the engine suite: with the flag off, the Lead Builder must be
// invisible — no catalog entry, and the loader in src/tools/index.js
// must stay conditional on the flag.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

delete process.env.LEAD_BUILDER;
const { TOOLKITS } = await import('../src/ia.js');
const { config } = await import('../src/config.js');

function growSlugs(toolkits) {
  const grow = toolkits.find((t) => t.key === 'grow');
  return grow.sections.flatMap((s) => s.tools.map((t) => t.slug));
}

test('flag off (default): no lead-builder entry anywhere in the catalog', () => {
  assert.equal(config.leadBuilder, false);
  assert.equal(growSlugs(TOOLKITS).includes('lead-builder'), false);
  const allSlugs = TOOLKITS.flatMap((t) => t.sections.flatMap((s) => s.tools.map((x) => `${t.key}/${x.slug}`)));
  assert.equal(allSlugs.includes('grow/lead-builder'), false);
});

test('loader: src/tools/index.js imports the handler only under the flag', () => {
  const loader = fs.readFileSync(new URL('../src/tools/index.js', import.meta.url), 'utf8');
  assert.match(loader, /if \(config\.leadBuilder\) await import\('\.\/lead-builder\.js'\)/);
});

test('flag on: the child process sees the catalog entry under Grow', () => {
  const script = `
    const { TOOLKITS } = await import('./src/ia.js');
    const grow = TOOLKITS.find((t) => t.key === 'grow');
    const slugs = grow.sections.flatMap((s) => s.tools.map((t) => t.slug));
    console.log(JSON.stringify({ has: slugs.includes('lead-builder') }));
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: new URL('..', import.meta.url).pathname,
    env: { ...process.env, LEAD_BUILDER: '1' },
    encoding: 'utf8',
  });
  assert.equal(JSON.parse(out.trim()).has, true);
});
