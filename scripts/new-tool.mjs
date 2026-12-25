// scripts/new-tool.mjs - stamp a new tool in the blessed shape (docs/CONVENTIONS.md).
//
//   node scripts/new-tool.mjs <toolkit> <slug> [--title "Human title"]
//
// Creates, refusing to overwrite anything:
//   src/<toolkit>/<slug>.js        the engine: scope-first functions, q()/one() data access,
//                                  typed errors, one pure helper the stamped test exercises
//   src/tools/<toolkit>-<slug>.js  the page adapter: registerTool('<toolkit>/<slug>'), the
//                                  POST action table, the e.crm catch, the view model
//   test/<toolkit>.<slug>.pure.test.js
// Then prints the hand steps that stay hand steps on purpose (ia.js line, the module list in
// src/tools/index.js, npm run map, the CHANGELOG line). Run it, fill in the TODOs, run the test.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const titleFlag = args.indexOf('--title');
const title = titleFlag >= 0 ? String(args[titleFlag + 1] || '') : '';
const positional = args.filter((a, i) => !a.startsWith('--') && (titleFlag < 0 || i !== titleFlag + 1));
const [toolkit, slug] = positional;

if (!/^[a-z][a-z0-9-]*$/.test(toolkit || '') || !/^[a-z][a-z0-9-]*$/.test(slug || '')) {
  console.error('usage: node scripts/new-tool.mjs <toolkit> <slug> [--title "Human title"]   (lowercase, digits, dashes)');
  process.exit(2);
}
const human = title || slug.split('-').map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');
const engineDir = join(root, 'src', toolkit);
if (!existsSync(engineDir)) {
  console.error(`src/${toolkit}/ does not exist. A tool's engine lives in its toolkit's src/ folder; make the folder first if this is a new toolkit, or fix the toolkit name.`);
  process.exit(2);
}

const engine = `// src/${toolkit}/${slug}.js - ${human}. TODO: say what this is, what it never does
// (sends nothing / no AI / money never appears - whatever is true), and the migration or flag
// that gates it, the way the neighbouring modules do.
import { q, one } from '../db.js';
${toolkit === 'crm' ? `import { fail, str, idOf } from './store.js';` : `// Errors: throw an Error subclass carrying { statusCode, crm: true } so the tool page can show
// the message (see src/crm/pay-math.js for the leaf-module shape, src/crm/store.js for CRM).`}

// ---------- pure rules (no database; unit-tested alone) ----------

// TODO: replace with the module's real first rule. Kept pure so the .pure test needs no DB.
export function cleanName(v) {
  return String(v ?? '').trim().replace(/\\s+/g, ' ');
}

// ---------- data (every query scoped by workspace_id and project_id) ----------

export async function listThings(s) {
  return q('SELECT * FROM TODO_table WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 200', [s.workspaceId, s.projectId]);
}

export async function getThing(s, id) {
  return one('SELECT * FROM TODO_table WHERE workspace_id=? AND project_id=? AND id=?', [s.workspaceId, s.projectId, id]);
}
`;

const adapter = `// ${human} - the page adapter for ${toolkit}/${slug}. Engine: src/${toolkit}/${slug}.js.
// Pattern: src/tools/crm-project-lists.js (the canonical tool, docs/CONVENTIONS.md).
import { registerTool } from './registry.js';
import * as engine from '../${toolkit}/${slug}.js';

const link = (ctx, extra = {}) => \`/${toolkit}/${slug}?\${new URLSearchParams({ project: String(ctx.project.id), ...extra })}\`;
const DONE = { 'save-thing': 'Saved.' };

registerTool('${toolkit}/${slug}', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first.' };
  const req = ctx.req; const q0 = req.query || {};
  const s = { workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id, role: ctx.user.role };
  const vm = { state: 'ok', view: '${toolkit}-${slug}', source: { name: 'RankHub (own records)', fetchedAt: new Date().toISOString(), cost: 0 } };
  if (req.method === 'POST') {
    const action = String(q0.action || '');
    const actions = { 'save-thing': (s2, b) => engine.getThing(s2, b.id) }; // TODO: wire the real actions
    try {
      if (!actions[action]) { vm.statusCode = 400; vm.error = vm.flash = 'Unknown action'; }
      else { vm.result = await actions[action](s, q0); vm.flash = DONE[action]; vm.redirect = link(ctx, { saved: action }); }
    } catch (e) { if (!e.crm) throw e; vm.statusCode = e.statusCode; vm.error = vm.flash = e.message; }
  }
  const rows = await engine.listThings(s);
  Object.assign(vm, {
    head: { title: '${human}', tabs: [], actions: [] },
    kpis: [{ label: 'Rows', value: rows.length }],
    extra: { rows, saved: q0.saved || '' },
  });
  return vm;
}, { cost: 'local' });
`;

const pureTest = `// test/${toolkit}.${slug}.pure.test.js - no database. TODO: real fixtures for ${human}.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const engine = await import('../src/${toolkit}/${slug}.js');

test('cleanName trims and collapses whitespace', () => {
  assert.equal(engine.cleanName('  a   b '), 'a b');
  assert.equal(engine.cleanName(null), '');
});
`;

const files = [
  [join(engineDir, `${slug}.js`), engine],
  [join(root, 'src', 'tools', `${toolkit}-${slug}.js`), adapter],
  [join(root, 'test', `${toolkit}.${slug}.pure.test.js`), pureTest],
];
for (const [path, body] of files) {
  if (existsSync(path)) { console.error(`refusing to overwrite ${path}`); process.exit(1); }
}
for (const [path, body] of files) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body); console.log(`wrote ${path.slice(root.length + 1)}`); }

console.log(`
Next steps (hand steps on purpose - docs/CONVENTIONS.md, "Build a tool"):
  1. Add the tool to src/ia.js (navigation is the source of truth) and '${toolkit}-${slug}'
     to the module list in src/tools/index.js (or its flag-gated block, if it ships dark).
  2. Replace TODO_table and the stub action with the real table and rules; add the migration
     if the table is new (next free number, stated in the PR).
  3. Add the custom view views/tools/${toolkit}-${slug}.ejs if the generic page is not enough.
  4. Run: node --test test/${toolkit}.${slug}.pure.test.js   then   npm run map
  5. Add the [Unreleased] line to CHANGELOG.md, tagged with your author type.`);
