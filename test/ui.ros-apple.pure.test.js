// ROS Apple design layer (2026-12-06): the pack's design tokens + legal pages,
// adapted onto the shipped App Library. Covers the two pack tests that apply to
// this branch's scope (pack #1 CSS contrast, pack #6 legal page render) plus the
// decoupling guarantees: no pack shell selectors in the shipped stylesheet, no
// ros-routes registry import or /api/v1/ros/navigation endpoint in the routes,
// the layer loads after library.css in both shells, and /privacy + /support are
// public paths. The pack's other tests cover modules this branch does not wire
// (ros-routes, job-search-move, offline-queue, measure-geometry).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import iosPublicRoutes, { renderAppleLegalPage } from '../src/routes/ios-public.js';
import { isPublicPath } from '../src/security.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const cssText = fs.readFileSync(path.join(root, 'public/ros-apple.css'), 'utf8');
const cssCode = cssText.replace(/\/\*[\s\S]*?\*\//g, ''); // selectors only, not the header map

function block(selector) {
  const start = cssCode.indexOf(selector);
  assert.ok(start >= 0, `missing block ${selector}`);
  const open = cssCode.indexOf('{', start);
  const close = cssCode.indexOf('}', open);
  return cssCode.slice(open, close);
}
function hexVar(blockText, name) {
  const match = blockText.match(new RegExp(`${name}:\\s*(#[0-9A-Fa-f]{6})`));
  assert.ok(match, `Missing CSS variable ${name}`);
  return match[1];
}
function relLuminance(hex) {
  const [r, g, b] = [0, 2, 4].map((i) => {
    const s = parseInt(hex.slice(1 + i, 3 + i), 16) / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrastRatio(hexA, hexB) {
  const l1 = relLuminance(hexA);
  const l2 = relLuminance(hexB);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test('pack #1 adapted: WCAG AA contrast (>= 4.5:1) for the shipped light tokens', () => {
  const light = block(':root');
  const bg = hexVar(light, '--ros-bg');
  const surface = hexVar(light, '--ros-surface');
  const muted = hexVar(light, '--ros-muted');
  const accent = hexVar(light, '--ros-accent');
  const warn = hexVar(light, '--ros-warn');
  const warnSoft = hexVar(light, '--ros-warn-soft');
  const danger = hexVar(light, '--ros-danger');
  const success = hexVar(light, '--ros-success');

  assert.ok(contrastRatio(muted, surface) >= 4.5);
  assert.ok(contrastRatio(muted, bg) >= 4.5);
  assert.ok(contrastRatio(warn, warnSoft) >= 4.5);
  assert.ok(contrastRatio('#FFFFFF', accent) >= 4.5);
  assert.ok(contrastRatio('#FFFFFF', danger) >= 4.5);
  assert.ok(contrastRatio('#FFFFFF', success) >= 4.5);
});

test('dark tokens ship with AA muted on the dark surface (dormant until a shell theme toggle exists)', () => {
  const dark = block('[data-theme="dark"]');
  assert.ok(contrastRatio(hexVar(dark, '--ros-muted'), hexVar(dark, '--ros-surface')) >= 4.5);
  assert.ok(contrastRatio(hexVar(dark, '--ros-ink'), hexVar(dark, '--ros-surface')) >= 4.5);
});

test('the layer maps onto shipped library classes and ports no pack shell selectors', () => {
  for (const shipped of ['.lib-bar', '.lib-dock', '.lib-wrap', '.lib-toggle', '.lib-btn', '.lib-badge', '.lib-box', '.lib-dest']) {
    assert.ok(cssCode.includes(shipped), `layer must style ${shipped}`);
  }
  for (const packOnly of ['.ros-shell', '.ros-sidebar', '.ros-topbar', '.ros-nav-item', '.ros-nav-group-label', '.ros-mobile-tabbar', '.ros-kanban', '.ros-drawer', '.ros-segmented', '.ros-btn', '.ros-table', '.ros-kpi']) {
    assert.ok(!cssCode.includes(packOnly), `pack-only selector ${packOnly} must not ship`);
  }
  assert.ok(!/(^|\n)\*\s*[,{]/.test(cssCode), 'no global * reset');
  assert.ok(cssCode.includes('env(safe-area-inset-bottom'), 'safe-area insets present');
});

test('both shells load ros-apple.css after library.css', () => {
  for (const layout of ['layout-library.ejs', 'layout-app.ejs']) {
    const text = fs.readFileSync(path.join(root, 'views', layout), 'utf8');
    const lib = text.indexOf('/static/library.css');
    const ros = text.indexOf('/static/ros-apple.css');
    assert.ok(lib >= 0 && ros > lib, `${layout} loads the layer after library.css`);
  }
});

test('routes are decoupled: no registry import, no navigation endpoint', () => {
  const src = fs.readFileSync(path.join(root, 'src/routes/ios-public.js'), 'utf8');
  // Code shapes only: the module header names ros-routes.js to document what was
  // dropped, so assert on import statements and route registrations, not strings.
  assert.ok(!/^\s*import\s[^;]*ros-routes/m.test(src), 'must not import the pack registry');
  assert.ok(!src.includes("app.get('/api"), 'must not register any API endpoint');
});

test('pack #6 adapted: /privacy page renders with zero placeholders', () => {
  const html = renderAppleLegalPage({ title: 'Privacy Policy', subtitle: 'Vertical Agent', supportEmail: 'support@verticalagent.app', sections: [{ heading: 'Data', body: 'In-app deletion.' }] });
  assert.ok(html.includes('Privacy Policy'));
  assert.ok(!html.includes('[Marcos chooses'));
  assert.ok(html.includes('/static/ros-apple.css'), 'uses the shipped static prefix');
  assert.ok(!html.includes('/public/ros-apple.css'), 'not the pack path');
});

test('legal page escapes interpolated values', () => {
  const html = renderAppleLegalPage({ title: 'T', subtitle: 'S', supportEmail: 'a@b.c', sections: [{ heading: 'H', body: '<script>alert(1)</script>' }] });
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(html.includes('&lt;script&gt;'));
});

function fakeReply() {
  return { type() { return this; }, send(body) { this.sent = body; return this; } };
}

test('/privacy and /support handlers serve the legal pages and both paths are public', async () => {
  const routes = new Map();
  iosPublicRoutes({ get: (p, h) => routes.set(p, h) }, { supportEmail: 'help@example.com' });
  assert.deepEqual([...routes.keys()].sort(), ['/privacy', '/support']);

  const privacy = fakeReply();
  await routes.get('/privacy')({}, privacy);
  assert.ok(privacy.sent.includes('Privacy Policy'));
  assert.ok(privacy.sent.includes('Data We Collect'));
  assert.ok(privacy.sent.includes('help@example.com'));

  const support = fakeReply();
  await routes.get('/support')({}, support);
  assert.ok(support.sent.includes('Help Center'));
  assert.ok(support.sent.includes('(555) 010-0100'));

  assert.equal(isPublicPath('/privacy'), true);
  assert.equal(isPublicPath('/support'), true);
});
