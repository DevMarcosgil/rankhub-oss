// test/css.tokens.test.js — no database. Every color literal must sit inside a token block.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const HEX = /#[0-9a-fA-F]{3,8}\b/g;

// Returns the hex literals that appear OUTSIDE any `:root { ... }` block (including `:root[data-app="…"] { … }`).
export function strayHex(css) {
  const withoutRoot = css.replace(/:root[^{]*\{[^}]*\}/g, '');
  return withoutRoot.match(HEX) || [];
}

test('strayHex catches a literal outside :root (fixture that must fail)', () => {
  assert.deepEqual(strayHex(':root { --a: #fff; }\n.x { color: #123456; }'), ['#123456']);
  assert.deepEqual(strayHex(':root { --a: #fff; }\n.x { color: var(--a); }'), []);
});

test('app.css has no color literal outside :root', () => {
  const css = fs.readFileSync(path.join(root, 'public/app.css'), 'utf8');
  assert.deepEqual(strayHex(css), []);
});

test('skin files contain no color literals outside :root', () => {
  for (const app of ['seo', 'crm', 'field']) {
    const file = path.join(root, `public/skin-${app}.css`);
    assert.ok(fs.existsSync(file), `${file} missing`);
    const css = fs.readFileSync(file, 'utf8');
    assert.deepEqual(strayHex(css), [], `${app}: color literal outside :root`);
  }
  for (const name of ['workspace.css', 'classic-unified.css', 'classic-tool.css']) {
    const css = fs.readFileSync(path.join(root, 'public', name), 'utf8');
    assert.deepEqual(strayHex(css), [], `${name}: color literal outside :root`);
  }
});

test('briefing.css has no color literal outside :root', () => {
  const css = fs.readFileSync(path.join(root, 'public/briefing.css'), 'utf8');
  assert.deepEqual(strayHex(css), []);
});

test('app.js reads the chart palette from tokens, not a literal list', () => {
  const js = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8');
  assert.ok(!/palette\s*=\s*\[\s*'#/.test(js), 'hard-coded palette array still present');
  assert.ok(js.includes("getPropertyValue('--chart-"), 'palette must read --chart-N tokens');
});

test('lane-a.css is folded into skin-seo and no view links it', () => {
  assert.ok(!fs.existsSync(path.join(root, 'public/lane-a.css')));
  const offenders = fs.readdirSync(path.join(root, 'views/tools'), { recursive: true, withFileTypes: true })
    .filter(file => file.isFile() && file.name.endsWith('.ejs'))
    .map(file => path.join(file.parentPath, file.name))
    .filter(file => fs.readFileSync(file, 'utf8').includes('lane-a.css'));
  assert.deepEqual(offenders, []);
  const skin = fs.readFileSync(path.join(root, 'public/skin-seo.css'), 'utf8');
  assert.ok(skin.includes('/* lane-a */'), 'lane-a rules carried over under a marker comment');
});
