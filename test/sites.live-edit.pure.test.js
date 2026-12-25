// SITE_LIVE_EDIT, the MCP half (pure: no database). The nine site_* tools exist only while the flag is
// on, and each one maps to exactly the REST call the API exposes — parity by construction.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { visibleTools, toRestCall, toolVisible } from '../src/api/mcp-tools.js';

const NAMES = ['site_theme_get', 'site_theme_set', 'site_css_get', 'site_css_set', 'site_features_list', 'site_feature_set', 'site_style_history', 'site_style_rollback', 'site_publish'];
const on = (k) => k === 'siteLiveEdit';
const off = () => false;

test('the site_* tools are listed only while SITE_LIVE_EDIT is on', () => {
  const listed = visibleTools(on).map((t) => t.name);
  for (const n of NAMES) assert.ok(listed.includes(n), n);
  const hidden = visibleTools(off).map((t) => t.name);
  for (const n of NAMES) assert.ok(!hidden.includes(n), n);
  for (const n of NAMES) assert.equal(toolVisible(n, on), true, n);
  for (const n of NAMES) assert.equal(toolVisible(n, off), false, n);
});

test('each site_* tool maps to its REST endpoint', () => {
  const a = { project: 7, site_id: 42 };
  assert.deepEqual(toRestCall('site_theme_get', a), { method: 'GET', path: '/api/v1/sites/live-edit/theme?project=7&site_id=42' });
  assert.deepEqual(toRestCall('site_theme_set', { ...a, theme: { primary: '#112233' } }), { method: 'POST', path: '/api/v1/sites/live-edit/theme', body: { project: 7, site_id: 42, theme: { primary: '#112233' } } });
  assert.deepEqual(toRestCall('site_css_get', a), { method: 'GET', path: '/api/v1/sites/live-edit/css?project=7&site_id=42' });
  assert.deepEqual(toRestCall('site_css_set', { ...a, css: '.x{}' }), { method: 'POST', path: '/api/v1/sites/live-edit/css', body: { project: 7, site_id: 42, css: '.x{}' } });
  assert.deepEqual(toRestCall('site_features_list', a), { method: 'GET', path: '/api/v1/sites/live-edit/features?project=7&site_id=42' });
  assert.deepEqual(toRestCall('site_feature_set', { ...a, feature: 'white_label', enabled: true }), { method: 'POST', path: '/api/v1/sites/live-edit/feature', body: { project: 7, site_id: 42, feature: 'white_label', enabled: true } });
  assert.deepEqual(toRestCall('site_style_history', a), { method: 'GET', path: '/api/v1/sites/live-edit/history?project=7&site_id=42' });
  assert.deepEqual(toRestCall('site_style_rollback', { ...a, version_id: 9 }), { method: 'POST', path: '/api/v1/sites/live-edit/rollback', body: { project: 7, site_id: 42, version_id: 9 } });
  assert.deepEqual(toRestCall('site_publish', { ...a, confirm: true }), { method: 'POST', path: '/api/v1/sites/live-edit/publish', body: { project: 7, site_id: 42, confirm: true } });
});

test('tool descriptions state the draft-instant / publish-gated boundary', () => {
  const tools = Object.fromEntries(visibleTools(on).map((t) => [t.name, t]));
  assert.match(tools.site_theme_set.description, /draft/i);
  assert.match(tools.site_publish.description, /confirm=true/);
});
