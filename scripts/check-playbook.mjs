#!/usr/bin/env node
// Coverage check + auto-field refresh for data/playbook.json (the agent playbook's single source).
//
//   node scripts/check-playbook.mjs           check only: exit 1 if any ia.js tool has no playbook entry
//                                             (or an entry names a tool that no longer exists)
//   node scripts/check-playbook.mjs --write   also refresh the generated fields of every tool entry and
//                                             add a stub for any new ia.js tool, then save the file
//
// Generated fields (overwritten by --write, never edit them by hand): title, path, toolkit, slug, source,
// inputs, handler_file, agent.json_url, agent.read_fields (KPI labels, table titles and column keys found
// statically in the handler that wins in src/tools/index.js load order). Every other field is hand-written
// and preserved. A stub for a new tool carries "TODO" text so the gap is visible, not invented.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { allTools } = await import(pathToFileURL(path.join(root, 'src/ia.js')).href); // a file URL: a bare A: path is not an ESM specifier on Windows
const PLAYBOOK = path.join(root, 'data/playbook.json');

// Direct registerTool calls in the same order as src/tools/index.js. Installer-only wrappers are omitted because
// they change an existing handler without registering a new key (doc-signing, CSV flattening, field-r13-sales).
const LOAD_ORDER = [
  'seo', 'seo-links', 'seo-domain', 'seo-engines', 'ai', 'traffic', 'local', 'content', 'ads', 'pr', 'social', 'reports', 'apps', 'harvest', 'playbook', 'quick-audit', 'quick-tools',
  'crm', 'crm-calendars', 'crm-calendar-setup', 'crm-conversations', 'crm-workflows', 'crm-payments', 'crm-sites', 'crm-reputation', 'crm-phone', 'crm-reporting', 'crm-objects', 'crm-reporting-extra', 'crm-dashboard-widgets', 'crm-launchpad', 'crm-ai',
  'field', 'field-photos', 'field-photo-inbox', 'field-share', 'field-sub-bids', 'field-roofr', 'field-plan', 'field-plan-ai', 'field-jn109', 'field-report-builder', 'field-photo-ai', 'field-dispatch', 'field-orders-list', 'field-chat', 'seo-broken-links', 'seo-discovery', 'seo-logs', 'citations', 'field-home', 'concierge', 'concierge-referrals',
  'books', 'books-reports', 'books-bank', 'books-payables', 'field-pm', 'field-pm-leases', 'field-pm-listing', 'field-pm-offers', 'pm-photos', 'books-compliance', 'books-planning', 'books-p7b', 'books-qbo', 'books-qbo2', 'crm-memberships',
  'seo-audit', 'seo-keywords', 'project-home', 'local-volume', 'backlink-engine', 'field-jn105', 'field-schedule', 'crm-email', 'crm-email-lane12', 'crm-email-w22', 'crm-channels-w25', 'crm-calendars-w31', 'field-performance', 'field-estimating', 'field-claim', 'r13-seo', 'field-r13-sales', 'seo-research',
  'crm-wa-w24', 'crm-social-dm-w24', 'crm-sender-w24', 'crm-email-dash-w24', // W2.4
  'field-job-files', 'field-roofr-h', 'field-estimator-embed',
  'crm-dashboards', // W7.1
  'citations', 'concierge-referrals', 'books-qbo', 'books-qbo2',
  'apps-factory', 'shelf', 'brand-kit', 'office', 'grow-hub', 'grow-launch', 'grow-journey', 'grow-ops', 'grow-territory', 'grow-stock', 'grow-board', 'crm-email-w23', 'crm-lane-h', 'g14-stubs', 'aeo-pack',
];

const uniq = (a) => [...new Set(a.filter(Boolean))];

// key -> { file, chunk } for the winning registration.
function handlerChunks() {
  const out = {};
  for (const m of LOAD_ORDER) {
    const f = path.join(root, 'src/tools', `${m}.js`);
    if (!fs.existsSync(f)) continue;
    const src = fs.readFileSync(f, 'utf8');
    const re = /registerTool\(\s*(['`])([^'`]+)\1/g;
    const hits = [...src.matchAll(re)].map((x) => ({ key: x[2], at: x.index }));
    hits.forEach((h, i) => {
      const chunk = src.slice(h.at, hits[i + 1]?.at ?? src.length);
      if (h.key.includes('${')) {
        // traffic.js registers the channel pages in a loop over a CHANNELS map.
        const keys = [...src.matchAll(/'(channel-[a-z-]+)':\s*\{/g)].map((x) => `traffic/${x[1]}`);
        for (const k of keys) out[k] = { file: `src/tools/${m}.js`, chunk };
      } else out[h.key] = { file: `src/tools/${m}.js`, chunk };
    });
  }
  return out;
}

function readFields(chunk) {
  const kpis = uniq([...chunk.matchAll(/\{\s*(?:key:\s*'[^']*',\s*)?label:\s*'([^']{1,60})',\s*value:/g)].map((x) => x[1])).slice(0, 10);
  const tables = uniq([...chunk.matchAll(/title:\s*'([^']{2,90})',\s*(?:note:[^,]*,\s*)?columns/g)].map((x) => x[1])).slice(0, 8);
  const tablesTpl = uniq([...chunk.matchAll(/title:\s*`([^`]{2,90})`,\s*columns/g)].map((x) => x[1].replace(/\$\{[^}]*\}/g, 'N'))).slice(0, 4);
  const columns = uniq([...chunk.matchAll(/\{\s*key:\s*'([a-zA-Z_][\w]*)',\s*label:\s*'[^']*'/g)].map((x) => x[1])).slice(0, 16);
  const view = (/view:\s*'([\w-]+)'/.exec(chunk) || [])[1] || null;
  const env = uniq([...chunk.matchAll(/envVar:\s*'([^']+)'/g)].map((x) => x[1]));
  return { kpis, tables: [...tables, ...tablesTpl], columns, view, needs_env: env };
}

function stub(t) {
  return {
    purpose: 'TODO: write what this tool is for.',
    question: 'TODO',
    decision: 'TODO',
    human: 'TODO',
    agent: { how: 'TODO' },
    cadence: 'on demand',
    cost_class: 'unknown',
    phases: [],
    dependencies: [],
  };
}

const pb = JSON.parse(fs.readFileSync(PLAYBOOK, 'utf8'));
const write = process.argv.includes('--write');
const tools = allTools();
const chunks = handlerChunks();
const ia = new Set(tools.map((t) => `${t.toolkit}/${t.slug}`));
const missing = [];
const extra = Object.keys(pb.tools || {}).filter((k) => !ia.has(k));
pb.tools = pb.tools || {};

for (const t of tools) {
  const key = `${t.toolkit}/${t.slug}`;
  if (!pb.tools[key]) {
    missing.push(key);
    if (!write) continue;
    pb.tools[key] = stub(t);
  }
  if (!write) continue;
  const e = pb.tools[key];
  const h = chunks[key];
  e.title = t.title;
  e.toolkit = t.toolkit;
  e.slug = t.slug;
  e.path = t.path;
  e.source = t.source || 'own data';
  e.inputs = t.inputs;
  e.agent = e.agent || {};
  e.agent.json_url = `${t.path}?format=json${e.agent.query ? `&${e.agent.query}` : ''}`;
  // The statically recognized registrations do not include installer-only wrappers. Preserve generated handler
  // metadata for those entries instead of erasing it during --write. New tools still get the honest empty state.
  if (h) {
    e.handler_file = h.file;
    e.agent.read_fields = readFields(h.chunk);
  } else if (!e.handler_file) {
    e.handler_file = null;
    e.agent.read_fields = { kpis: [], tables: [], columns: [], view: null, needs_env: [], note: 'no handler registered: the page renders the honest placeholder (state empty)' };
  }
}

if (write) {
  // Keep the ia.js order so diffs stay readable.
  const ordered = {};
  for (const t of tools) ordered[`${t.toolkit}/${t.slug}`] = pb.tools[`${t.toolkit}/${t.slug}`];
  pb.tools = ordered;
  // Number the loop steps 1..N in order so humans and agents can say "step 14".
  let n = 0;
  for (const ph of pb.loop || []) for (const s of ph.steps || []) s.n = ++n;
  pb.step_count = n;
  pb.generated_at = new Date().toISOString().slice(0, 10);
  pb.tool_count = tools.length;
  fs.writeFileSync(PLAYBOOK, JSON.stringify(pb, null, 2) + '\n');
}

// Loop steps must name real routes.
const badRoutes = [];
for (const ph of pb.loop || []) for (const s of ph.steps || []) for (const r of s.tools || []) {
  const k = r.replace(/^\//, '').split('?')[0];
  if (!ia.has(k) && !r.startsWith('/api/') && !r.startsWith('/settings/') && !r.startsWith('/projects/')) badRoutes.push(`${s.id}: ${r}`);
}
const todo = Object.entries(pb.tools).filter(([, e]) => /TODO/.test(JSON.stringify(e))).map(([k]) => k);

console.log(`ia.js tools: ${tools.length} · playbook entries: ${Object.keys(pb.tools).length} · missing: ${missing.length}${write && missing.length ? ' (stubbed)' : ''} · stale: ${extra.length} · TODO: ${todo.length} · bad loop routes: ${badRoutes.length}`);
if (missing.length) console.log('missing:', missing.join(', '));
if (extra.length) console.log('stale (not in ia.js):', extra.join(', '));
if (todo.length) console.log('TODO entries:', todo.join(', '));
if (badRoutes.length) console.log('bad loop routes:', badRoutes.join(', '));
process.exit((!write && missing.length) || extra.length || badRoutes.length ? 1 : 0);
