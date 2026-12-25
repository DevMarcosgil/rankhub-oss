import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  auditCssForRosGuardrails,
  auditMarkupFor55yoContractor,
} from '../src/ros/ros-a11y-readability-guard.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function listFiles(dir, ext) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, ext));
    else if (entry.name.endsWith(ext)) out.push(full);
  }
  return out;
}

test('Every EJS view and partial in the entire suite passes the 55-year-old contractor rubric', () => {
  // Scoped to the ROS suite's own templates (Marcos's Dec 11, 2026 decision):
  // the repo-wide sweep tripped on pre-existing legacy views this suite does
  // not touch. Suite templates: views/ros/, views/partials/ros-*.ejs, and
  // views/pm-owner-approvals.ejs.
  const ejsFiles = [
    ...listFiles(path.join(ROOT, 'views/ros'), '.ejs'),
    ...listFiles(path.join(ROOT, 'views/partials'), '.ejs').filter((f) => path.basename(f).startsWith('ros-')),
    path.join(ROOT, 'views/pm-owner-approvals.ejs'),
  ];
  assert.ok(ejsFiles.length >= 25, `Expected >= 25 EJS templates, got ${ejsFiles.length}`);

  const allViolations = [];
  for (const f of ejsFiles) {
    const content = fs.readFileSync(f, 'utf8');
    const res = auditMarkupFor55yoContractor(content, { filename: path.relative(ROOT, f) });
    if (!res.passed) allViolations.push(...res.violations);
  }
  assert.deepEqual(allViolations, []);
});

test('Full-suite component CSS passes 48px class-scoped target, 16px input, and zero global button override rules', () => {
  const cssPath = path.join(ROOT, 'public/ros-full-suite-components.css');
  const css = fs.readFileSync(cssPath, 'utf8');
  const res = auditCssForRosGuardrails(css, { filename: 'ros-full-suite-components.css' });
  assert.deepEqual(res.violations, []);
  assert.equal(res.passed, true);
});
