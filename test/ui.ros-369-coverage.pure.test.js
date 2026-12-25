import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  CANONICAL_PAGE_TITLES,
  RETIRED_ROUTE_REDIRECTS,
  resolveDeterministicBack,
  resolveCanonicalPageTitle,
  buildRosPageSchema,
  validateRosPageSchema,
} from '../src/ros/ros-universal-schema.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

function walkFiles(dir, exts) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, exts));
    else if (exts.some((e) => entry.name.endsWith(e))) out.push(full);
  }
  return out;
}

test('Every EJS view/partial and client JS file obeys strict CSP and zero WSG references', () => {
  // Scoped to the ROS suite's own files (Marcos's Dec 11, 2026 decision): the
  // repo-wide sweep tripped on 119 pre-existing legacy views with inline
  // handlers that this suite does not touch. Suite views live in views/ros/,
  // views/partials/ros-*.ejs and views/pm-owner-approvals.ejs; suite client
  // assets are public/ros-*; suite engines are src/ros/.
  const files = [
    ...walkFiles(path.join(ROOT, 'views/ros'), ['.ejs']),
    ...walkFiles(path.join(ROOT, 'views/partials'), ['.ejs']).filter((f) => path.basename(f).startsWith('ros-')),
    path.join(ROOT, 'views/pm-owner-approvals.ejs'),
    // The suite's 9 delivered client assets, named explicitly: a ros- prefix
    // sweep would also catch main's older ROS-lane files (ros-apple.css,
    // ros-project-switcher.js, ...), which are not part of this suite.
    ...[
      'ros-universal-schema.css', 'ros-universal-schema.js',
      'ros-full-suite-components.css', 'ros-full-suite-client.js',
      'ros-field-extensions-client.js', 'ros-ops-client.js',
      'ros-draft-autosave.js', 'ros-offline-photo-queue.js',
      'ros-signature-pad.js',
    ].map((n) => path.join(ROOT, 'public', n)),
    ...walkFiles(path.join(ROOT, 'src/ros'), ['.js']),
  ];
  assert.ok(files.length >= 16, `Expected >= 16 overhaul source files, found ${files.length}`);

  for (const f of files) {
    const rel = path.relative(ROOT, f);
    const text = fs.readFileSync(f, 'utf8');
    if (f.endsWith('.ejs') || f.endsWith('.js')) {
      assert.doesNotMatch(text, /\bon(click|change|submit)\s*=/i, `CSP violation in ${rel}`);
    }
    assert.doesNotMatch(text, /\bWhite Services Group\b|\bWSG\b/i, `Forbidden WSG reference in ${rel}`);
    if (f.endsWith('.ejs')) {
      assert.doesNotMatch(text, /["']\/public\//i, `Must use /static/ instead of /public/ in ${rel}`);
    }
  }
});

test('All 10 ROS Apps + Books + Grow + Settings routes validate 6-zone schema with zero Classic ejections', () => {
  const sampleRoutes = [
    '/library',
    '/library/dock',
    '/library/app/today',
    '/library/app/jobs',
    '/field/board',
    '/field/estimates',
    '/field/proposals',
    '/field/sketch-pro',
    '/library/app/schedule',
    '/field/calendar',
    '/field/dispatch',
    '/library/app/customers',
    '/crm/contacts',
    '/crm/companies',
    '/pm/properties',
    '/pm/owner-approvals',
    '/library/app/calls',
    '/crm/phone',
    '/crm/tasks',
    '/library/app/capture',
    '/field/photos',
    '/library/app/money',
    '/field/payments',
    '/books/home',
    '/books/statements',
    '/books/1099',
    '/library/app/grow',
    '/seo/optimizer',
    '/local/gbp-audit',
    '/social/planner',
    '/library/app/ask',
    '/field/search',
    '/library/app/all-tools',
    '/settings/company',
    '/settings/developer',
    '/settings/domains',
    '/settings/scoring',
  ];

  for (const route of sampleRoutes) {
    const schema = buildRosPageSchema({
      pathname: route,
      title: resolveCanonicalPageTitle(route, 'Page'),
      project: { id: 22, name: 'Bluegrass Test Services LLC', brand_key: 'default' },
    });
    const check = validateRosPageSchema(schema);
    assert.equal(check.valid, true, `Schema failed for ${route}: ${check.errors.join(', ')}`);
    const back = resolveDeterministicBack(route);
    if (route !== '/library') {
      assert.ok(back && back.back_url.startsWith('/'), `Missing back_url for ${route}`);
      assert.doesNotMatch(back.back_url, /classic/i, `Back URL for ${route} must stay in ROS`);
    }
  }
});

test('All 15 canonical H1 overrides and 9 retired 301 redirects are valid non-empty targets', () => {
  assert.equal(Object.keys(CANONICAL_PAGE_TITLES).length, 15);
  for (const [route, title] of Object.entries(CANONICAL_PAGE_TITLES)) {
    assert.ok(route.startsWith('/'));
    assert.ok(title.length >= 4, `Title too short for ${route}`);
  }
  assert.equal(Object.keys(RETIRED_ROUTE_REDIRECTS).length, 9);
  for (const [oldPath, newPath] of Object.entries(RETIRED_ROUTE_REDIRECTS)) {
    assert.ok(oldPath.startsWith('/') && newPath.startsWith('/'));
    assert.notEqual(oldPath, newPath);
  }
});

test('CSS enforces bottom dock clearance, safe-area inset, and 390px ergonomics', () => {
  const css = fs.readFileSync(path.join(ROOT, 'public/ros-universal-schema.css'), 'utf8');
  assert.match(css, /\.ros-bottom-dock\s*\{/);
  assert.match(css, /env\(safe-area-inset-bottom/);
  assert.match(css, /padding:\s*12px 14px 104px/);
  assert.match(css, /:is\(body\.lib,\s*body\[data-shell="ros"\]\)\s*\.books-hero/);
});
