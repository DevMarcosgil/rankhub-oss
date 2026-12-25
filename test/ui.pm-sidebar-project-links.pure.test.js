// Classic crawl fix batch 3 (2026-12-20): the Classic PM sidebar rendered its
// Property reviews links (/pm/rent-review, /pm/rent-comparison, /pm/installments,
// plus /pm/home and /pm/owner-review) WITHOUT ?project=, and the routes 404
// without it — click-verified dead in Project 22 during the crawl. The
// Connected-hubs nav in the same partial already carries ?project=; the PM nav
// must do the same whenever a current project exists.
// Pure: reads the partial.   node --test test/ui.pm-sidebar-project-links.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const src = fs.readFileSync(new URL('../views/partials/classic-sidebar.ejs', import.meta.url), 'utf8');
const PM_LINKS = ['/pm/home', '/pm/owner-review', '/pm/rent-review', '/pm/rent-comparison', '/pm/installments'];

test('no PM hub link is rendered bare (every one carries the project param)', () => {
  for (const path of PM_LINKS) {
    assert.ok(!src.includes(`href="${path}"`), `bare sidebar link remains: ${path}`);
    assert.ok(src.includes(`href="${path}<%= _pmQ %>"`), `sidebar link does not append the project param: ${path}`);
  }
  assert.match(src, /const _pmQ = _pmPid \? `\?project=\$\{_pmPid\}` : ''/, 'the PM nav builds its project query from the current project');
});
