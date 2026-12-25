// Classic crawl fix batch 1 (2026-12-20): topbar crowding on ~39 Classic pages.
// Root cause (classic-unified.css): at min-width:1181px the app-switcher was made
// unshrinkable (flex-shrink: 0, "preserve the full app names") while .account is
// flex: 1 1 auto with min-width: 0 — so the account cluster absorbed the whole
// squeeze, its nowrap children overflowed and painted over the last app pill
// ("Notes" -> "No"), the user chip clipped, and the theme chip overlapped.
// Fix contract: the pill strip is the flexible element (shrinks + scrolls
// internally, full labels kept), the account cluster never shrinks.
// Pure: reads the stylesheet only.   node --test test/ui.classic-topbar-crowding.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const css = fs.readFileSync(new URL('../public/classic-unified.css', import.meta.url), 'utf8');

test('desktop layer never makes the app-switcher unshrinkable', () => {
  assert.ok(!/\.app-switcher\s*\{[^}]*flex-shrink:\s*0/.test(css),
    'no .app-switcher rule may set flex-shrink: 0 (that is what squeezed the account cluster)');
  assert.ok(!/\.app-switcher\s*\{[^}]*flex:\s*0\s+0\s+auto/.test(css),
    'no .app-switcher rule may pin flex: 0 0 auto');
});

test('pill strip scrolls internally with full labels instead of clipping', () => {
  const pills = css.match(/body\.classic-unified \.topbar \.app-pills\s*\{[^}]*\}/);
  assert.ok(pills, 'classic-unified keeps a .app-pills rule');
  assert.match(pills[0], /overflow-x:\s*auto/, 'pill strip scrolls horizontally when it cannot fit');
  const link = css.match(/body\.classic-unified \.topbar \.app-link\s*\{[^}]*\}/);
  assert.ok(link, 'classic-unified keeps a .app-link rule');
  assert.match(link[0], /white-space:\s*nowrap/, 'pill labels stay whole (no mid-word truncation)');
});

test('account cluster is fixed-size; the switcher absorbs the squeeze', () => {
  const account = css.match(/body\.classic-unified \.topbar \.account\s*\{[^}]*\}/);
  assert.ok(account, 'classic-unified keeps a .topbar .account rule');
  assert.match(account[0], /flex:\s*0\s+0\s+auto/, 'account cluster must not be the flexible element');
  const switcher = css.match(/body\.classic-unified \.topbar > \.app-switcher\s*\{[^}]*\}/);
  assert.ok(switcher, 'classic-unified keeps a .topbar > .app-switcher rule');
  assert.match(switcher[0], /min-width:\s*0/, 'switcher may shrink below its content width');
});
