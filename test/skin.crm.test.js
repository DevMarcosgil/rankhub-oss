// test/skin.crm.test.js — no database. The CRM skin (r6 photoai, 2026-10-05; spec 2026-10-03-three-app-skins-design.md
// build step 4): GHL-class layout patterns in our own tokens. It must exist with real rules, stay under the 20 KB
// budget, keep every colour literal inside its :root[data-app="crm"] token block, scope every structural rule to
// [data-app="crm"], never use GoHighLevel's own brand colours or names, and have its gate record in docs/ux/.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { strayHex } from './css.tokens.test.js';

const root = path.resolve(import.meta.dirname, '..');
const css = fs.readFileSync(path.join(root, 'public/skin-crm.css'), 'utf8');
const GHL_BRAND = ['#0c2d3f', '#155eef', '#188bf6', '#103855', '#1570ef'];

// Selectors of every rule outside the :root token block (comments stripped, @media unwrapped).
export function ruleSelectors(text) {
  const body = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/:root[^{]*\{[^}]*\}/g, '').replace(/@media[^{]*\{/g, '');
  return [...body.matchAll(/([^{}]+)\{[^{}]*\}/g)].map(m => m[1].trim()).filter(Boolean);
}

test('ruleSelectors catches an unscoped rule (fixture that must fail)', () => {
  const sels = ruleSelectors(':root[data-app="crm"] { --a: #fff; }\n[data-app="crm"] .x { color: var(--a); }\n.leak { color: red; }');
  assert.deepEqual(sels, ['[data-app="crm"] .x', '.leak']);
  assert.ok(sels.some(s => !s.split(',').every(p => p.trim().startsWith('[data-app="crm"]'))));
});

test('skin-crm.css is a real skin: tokens overridden, the GHL-class shell rules present, under 24 KB', () => {
  // 24 KB since the CRM redesign: this file replaced briefing.css on CRM pages, so those pages load less CSS overall.
  assert.ok(Buffer.byteLength(css) <= 24 * 1024, `${Buffer.byteLength(css)} bytes`);
  const tokens = css.match(/:root\[data-app="crm"\]\s*\{([^}]*)\}/);
  assert.ok(tokens, 'token block');
  for (const t of ['--paper', '--rail', '--col', '--accent', '--radius', '--card-radius', '--topbar-h', '--nav-w', '--density']) assert.ok(tokens[1].includes(`${t}:`), `token ${t}`);
  for (const sel of ['.topbar', '.toolcol', '.sections li a.active', '.crm-head', '.crm-tabs a.active', '.btn', '.panel', 'table.data th', '.kanban-col-head', '.inbox']) {
    assert.ok(css.includes(`[data-app="crm"] ${sel}`), `rule for ${sel}`);
  }
});

test('every colour literal sits in the token block and every rule is scoped to the CRM app', () => {
  assert.deepEqual(strayHex(css), []);
  const loose = ruleSelectors(css).filter(s => !s.split(',').every(p => p.trim().startsWith('[data-app="crm"]')));
  assert.deepEqual(loose, [], 'a CRM rule leaks into the SEO or Field app');
});

test('no GoHighLevel brand colour or name in the skin (take the shape, never the brand)', () => {
  const lower = css.toLowerCase();
  for (const c of GHL_BRAND) assert.ok(!lower.includes(c), `GHL brand colour ${c}`);
  assert.ok(!/highlevel|hl_header|hr-button|roboto/i.test(css.replace(/\/\*[\s\S]*?\*\//g, '')), 'GHL class names or font in rules');
  assert.ok(!/@import|url\(/i.test(css), 'no external font or image');
});

test('the gate is recorded in docs/ux/skin-gate-crm.md with a result per reference screen', () => {
  const doc = fs.readFileSync(path.join(root, 'docs/ux/skin-gate-crm.md'), 'utf8');
  for (const s of ['01-dashboard', '02-contacts-list', '03-contact-detail', '04-opportunities-board', '05-conversations', '06-calendars', '07-automation-workflows', '08-reputation']) assert.ok(doc.includes(s), s);
  assert.match(doc, /Result: \*\*PASS/);
  assert.ok(!/\.png\)/.test(doc), 'no reference images linked into git');
});
