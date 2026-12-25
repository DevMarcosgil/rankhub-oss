import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  withRosLayoutProjects,
  filterDuplicateJobTiles,
  normalizeRosDockLinks,
  ensureModeToggleLocals,
  formatUsPhone,
  humanizeSeoLabel,
} from '../src/ui/ux-55yo-helpers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

test('Defect #2: withRosLayoutProjects populates business switcher across all ROS launchers', () => {
  const projects = [
    { id: 1, name: 'Acme Roofing' },
    { id: 2, name: 'Acme Property Group' },
  ];
  const out = withRosLayoutProjects({ tool: 'Jobs' }, projects, 2);
  assert.equal(out.projects.length, 2);
  assert.equal(out.project.name, 'Acme Property Group');
  assert.equal(out.showBusinessSwitcher, true);
});

test('Defect #3: filterDuplicateJobTiles drops singular duplicates but preserves /crm/payments', () => {
  const input = [
    { title: 'Estimate', path: '/field/estimate' },
    { title: 'Estimates', path: '/field/estimates' },
    { title: 'Material Order', path: '/field/order' },
    { title: 'Material Orders', path: '/field/orders' },
    { title: 'Job', path: '/field/job' },
    { title: 'Jobs', path: '/field/jobs' },
    { title: 'Payments', path: '/crm/payments' },
  ];
  const filtered = filterDuplicateJobTiles(input);
  const paths = filtered.map((t) => t.path);
  assert.deepEqual(paths, ['/field/estimates', '/field/orders', '/field/jobs', '/crm/payments']);
});

test('Defect #4: normalizeRosDockLinks fixes Today and Jobs dock routes', () => {
  const dock = normalizeRosDockLinks([
    { label: 'Today', href: '/field/home' },
    { label: 'Jobs', href: '/field/board' },
    { label: 'Money', href: '/library/app/money' },
  ]);
  assert.equal(dock[0].href, '/library/app/today');
  assert.equal(dock[1].href, '/library/app/jobs');
  assert.equal(dock[2].href, '/library/app/money');
});

test('Defect #5: ensureModeToggleLocals prevents Classic dead ends on /field/board and /field/payments', () => {
  const board = ensureModeToggleLocals({}, '/field/board');
  assert.equal(board.showModeToggle, true);
  assert.equal(board.rosReturnHref, '/library/app/jobs');

  const pay = ensureModeToggleLocals({}, '/field/payments');
  assert.equal(pay.showModeToggle, true);
  assert.equal(pay.rosReturnHref, '/library/app/money');
});

test('Defect #8: formatUsPhone and humanizeSeoLabel clean up contacts and SEO tables', () => {
  assert.equal(formatUsPhone('+15550100100'), '(555) 010-0100');
  assert.equal(formatUsPhone('5550100100'), '(555) 010-0100');
  assert.equal(humanizeSeoLabel('broken_internal_link'), 'Broken internal link');
  assert.equal(humanizeSeoLabel('sc-domain:acmeroofing.example'), 'acmeroofing.example');
});

test('CSS and EJS guardrails: no WSG, no inline JS, no global 48px button height override', () => {
  const css = fs.readFileSync(path.join(repoRoot, 'public/ux-55yo-fixes.css'), 'utf8');
  const ejs = fs.readFileSync(path.join(repoRoot, 'views/partials/classic-ros-escape-bar.ejs'), 'utf8');
  assert.ok(!/min-height\s*:\s*48px/i.test(css));
  assert.ok(!/Legacy Services Group|\bWSG\b/i.test(css + ejs));
  assert.ok(!/\bonclick\s*=|\bonchange\s*=/i.test(ejs));
});
