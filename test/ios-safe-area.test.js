// iPhone camera cut-out: the app layouts must ask for viewport-fit=cover, or env(safe-area-inset-*) is 0 in the iPhone app
// (Capacitor, contentInset never) and the top bar sits under the Dynamic Island. Sideways phones get the desktop layout,
// so the bar and the shell pad for the cut-out there too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('app and public layouts set viewport-fit=cover', () => {
  for (const f of ['views/layout.ejs', 'views/layout-public.ejs']) {
    const m = read(f).match(/<meta name="viewport" content="([^"]+)"/);
    assert.ok(m, `${f} has a viewport meta`);
    assert.match(m[1], /viewport-fit=cover/, `${f} viewport-fit=cover`);
  }
});

test('sideways phones: the desktop top bar and shell pad for the cut-out; the public pages pad all sides', () => {
  const css = read('public/briefing.css');
  const wide = css.slice(css.lastIndexOf('@media (min-width: 769px) {'));
  assert.match(wide, /body\.app \.topbar \{[^}]*padding-left: env\(safe-area-inset-left\)/);
  assert.match(wide, /\.shell \{[^}]*padding-left: env\(safe-area-inset-left\)[^}]*padding-right: env\(safe-area-inset-right\)/);
  assert.match(css, /body\.public \{ padding: env\(safe-area-inset-top\) env\(safe-area-inset-right\) env\(safe-area-inset-bottom\) env\(safe-area-inset-left\)/);
  assert.match(css, /body\.app \.topbar \{ display: grid;[^}]*0 env\(safe-area-inset-left\); height/, 'phone top bar pads the left inset');
});
