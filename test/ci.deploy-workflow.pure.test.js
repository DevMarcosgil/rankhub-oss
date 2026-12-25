import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ROS_HUB_DESTINATIONS,
  assertAllowedLiveOrigin,
  assertSafeTestProject,
  extractHubCardLinks,
  inspectPageBody,
  normalizeProjectScopedPath,
} from '../scripts/ros-live-walk.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('assertSafeTestProject allows Project 22 and blocks real business projects', () => {
  assert.equal(assertSafeTestProject(22), 22);
  assert.equal(assertSafeTestProject('22'), 22);
  for (const realId of [1, 2, 4, 6, 20, 21]) {
    assert.throws(() => assertSafeTestProject(realId), /Project 22/);
  }
  assert.throws(() => assertSafeTestProject(0), /Invalid project ID/);
});

test('assertAllowedLiveOrigin permits only https://ops.example.com', () => {
  assert.equal(assertAllowedLiveOrigin('https://ops.example.com/library'), 'https://ops.example.com');
  assert.throws(() => assertAllowedLiveOrigin('http://ops.example.com'), /Refusing/);
  assert.throws(() => assertAllowedLiveOrigin('https://evil.example.com'), /Refusing/);
});

test('extractHubCardLinks scopes discovered internal card routes to project=22 and drops unsafe targets', () => {
  const links = extractHubCardLinks([
    '/ros/jobs',
    '/ros/money/invoices?project=1',
    '/ros/money/tax-pack.csv?project=22',
    '/api/ros/v2/health',
    '/logout',
    'https://external.example.com/page',
    'tel:+15550100100',
    '#top',
  ], 22);

  assert.deepEqual(links, [
    '/ros/jobs?project=22',
    '/ros/money/invoices?project=22',
  ]);
  assert.equal(normalizeProjectScopedPath('/ros/settings/company?tab=brand#header', 22), '/ros/settings/company?tab=brand&project=22');
  assert.equal(ROS_HUB_DESTINATIONS.length, 11);
});

test('inspectPageBody detects NaN, undefined, and null HTML rendering leaks', () => {
  assert.deepEqual(inspectPageBody('<div data-shell="ros"><p>$1,250.00</p></div>'), { clean: true, leaks: [] });
  assert.equal(inspectPageBody('<span>$NaN</span>').clean, false);
  assert.equal(inspectPageBody('<td>undefined</td>').clean, false);
  assert.equal(inspectPageBody('<td>null</td>').clean, false);
});

test('deploy.yml enforces least privilege, non-cancelling concurrency, secret scrub, and Project 22 live walk', () => {
  const activePath = path.join(ROOT, '.github', 'workflows', 'deploy.yml');
  const stagedPath = path.join(ROOT, 'docs', 'workflows', 'deploy.yml');
  const ymlPath = fs.existsSync(activePath) ? activePath : stagedPath;
  const yml = fs.readFileSync(ymlPath, 'utf8');
  assert.match(yml, /branches:\s*\[main\]/);
  assert.match(yml, /cancel-in-progress:\s*false/);
  assert.match(yml, /permissions:\s*\n\s*contents:\s*read/);
  assert.match(yml, /node scripts\/map\.mjs --check/);
  assert.match(yml, /node scripts\/gates\.mjs/);
  assert.match(yml, /python3 scripts\/deploy\.py --code-only/);
  assert.match(yml, /python3 scripts\/deploy\.py --no-release/);
  assert.match(yml, /if:\s*always\(\)\s*\n\s*run:\s*rm -rf "\$HOME\/\.openclaw"/);
  assert.match(yml, /ROS_WALK_PROJECT_ID:\s*'22'/);
  assert.match(yml, /node scripts\/ros-live-walk\.mjs https:\/\/centraltree\.pro/);
});
