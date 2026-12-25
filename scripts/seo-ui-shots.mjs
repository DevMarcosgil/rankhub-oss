// Renders the main SEO pages from the real templates (no database) and saves desktop,
// phone portrait and phone landscape screenshots. Usage: node scripts/seo-ui-shots.mjs before|after
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import ejs from 'ejs';
import { TOOLKITS, toolPath, appHome, APPS, findTool } from '../src/ia.js';
import { icon, TOOLKIT_ICONS } from '../src/ui/icons.js';
import { mobileNav } from '../src/ui/mobile-nav.js';
import { priceHint, showPrices, plainPrices } from '../src/simple/prices.js';
import { launchPhone } from './lib/cdp-phone.mjs';

const root = path.resolve(import.meta.dirname, '..');
const phase = process.argv[2] === 'after' ? 'after' : 'before';
const outDir = path.join(root, 'docs/project/seo-ui-review');
const shots = [
  ['dashboard', 'seo', 'dashboard', 'tool'],
  ['ranks', 'seo', 'position-tracking', 'tool'],
  ['audit', 'seo', 'site-audit', 'site-audit'],
  ['backlinks', 'seo', 'backlinks', 'seo-backlinks'],
  ['keywords', 'seo', 'keyword-overview', 'seo-keyword-overview'],
  ['visibility', 'ai', 'visibility', 'ai-visibility'],
  ['reports', 'reports', 'my-reports', 'tool'],
];
const viewports = [
  ['desktop', 1280, 800, false],
  ['portrait', 390, 844, true],
  ['landscape', 844, 390, true],
];

function pageModel(toolkitKey, slug, view) {
  const found = findTool(toolkitKey, slug);
  const toolkit = found.toolkit;
  const tool = found.tool;
  const project = { id: 7, name: 'Acme Roofing', domain: 'acmeroofing.example', location_name: 'Richmond, KY' };
  const columns = [
    { key: 'keyword', label: 'Keyword', kind: 'keyword' },
    { key: 'position', label: 'Position', kind: 'int', align: 'right' },
    { key: 'url', label: 'URL', kind: 'url' },
  ];
  const rows = [
    { keyword: 'emergency roof repair richmond ky', position: 8, url: 'https://acmeroofing.example/emergency' },
    { keyword: 'flat roof repair lexington ky', position: 14, url: 'https://acmeroofing.example/flat-roof' },
  ];
  const vm = {
    state: 'ok',
    kpis: [
      { label: 'Visibility', value: '32%', sub: 'tracked keywords' },
      { label: 'Health', value: 86, sub: 'latest crawl' },
      { label: 'Keywords', value: 42, sub: 'in the top 30' },
    ],
    tables: [{ title: 'Rankings', columns, rows, note: 'Sample rows for the layout review. No data call.' }],
    source: { name: 'RankHub review fixture', fetchedAt: '2026-11-20T12:00:00Z', cost: 0, cached: true },
    tabs: [
      { key: 'overview', label: 'Overview' },
      { key: 'issues', label: 'Issues', count: 6 },
      { key: 'pages', label: 'Pages' },
    ],
    extra: {},
  };
  if (view === 'site-audit') {
    vm.extra = {
      cards: [
        { tone: 'good', label: 'Health', score: 86, sub: '4 errors' },
        { tone: 'warn', label: 'Warnings', score: 11, sub: 'open' },
        { tone: 'bad', label: 'Errors', score: 4, sub: 'to fix' },
      ],
      auditPanel: { canManage: true, schedule: 'weekly', email: false, jsRender: false, pdfHref: '/seo/site-audit?format=pdf&project=7', share: null, webhooks: null },
      crawl: { id: 12, score: 86, finishedAt: '2026-11-18T15:00:00Z', pages: 40, pageLimit: 100 },
      showGroups: false,
      startHref: '/seo/site-audit?project=7',
      startLabel: 'Start a new crawl',
    };
  }
  if (view === 'seo-backlinks') {
    vm.extra = {
      gauges: [
        { label: 'Authority', value: 28, note: 'own score' },
        { label: 'Dofollow', value: 71, note: 'share of links' },
      ],
      chips: [{ key: 'new', label: 'New', active: true }, { key: 'lost', label: 'Lost', active: false }],
      attr: 'all',
    };
    vm.moreTabs = [{ key: 'backlinks', label: 'Backlinks' }, { key: 'domains', label: 'Referring domains' }];
  }
  if (view === 'seo-keyword-overview') {
    vm.extra = { tab: 'one', prices: { overview: 0.01, serp: 0.02, ideas: 0.01, global: 0.01 }, plan: { blocks: [], total: 0.03 }, opts: { ideas: true, global: false } };
    vm.tabs = [{ key: 'one', label: 'One keyword' }, { key: 'bulk', label: 'Bulk' }];
  }
  if (view === 'ai-visibility') {
    vm.extra = { mentions: { ran: false, priceUsd: 0.05, location: 'United States', platforms: { google: 'Google AI Overview', chat_gpt: 'ChatGPT' }, platform: 'google', runHref: '/ai/visibility?project=7' } };
  }
  return { toolkit, tool, project, vm };
}

async function renderPage(toolkitKey, slug, view) {
  const { toolkit, tool, project, vm } = pageModel(toolkitKey, slug, view);
  const appToolkits = TOOLKITS.filter((t) => t.app === 'seo');
  const locals = {
    app: 'seo', appName: 'RankHub', title: tool.title, tool, toolkit, toolkits: TOOLKITS, appToolkits,
    project, projects: [project, { id: 8, name: 'Acme Property Group', domain: 'acmeproperty.example', location_name: 'Lexington, KY' }],
    query: { project: '7', tab: 'overview' }, input: { tab: 'overview', keyword: 'roof repair richmond ky', domain: project.domain, location: 1017818, device: 'desktop' },
    vm, auth: { kind: 'session', user: { name: 'Workspace Owner', email: 'marcos@example.com', role: 'owner', ui_mode: 'advanced' }, workspace: { id: 1, name: 'RankHub', plan: 'internal', timezone: 'America/New_York' }, workspaces: [] },
    tr: (s) => s, fmt: (n) => (n == null ? '—' : String(n)), fmtLocal: (d) => (d ? String(d).slice(0, 16).replace('T', ' ') : ''),
    asset: (s) => s, icon, toolPath, toolkitIcons: TOOLKIT_ICONS, fieldNavIcon: () => 'home', mobileNav, APPS,
    apps: new Set(APPS), appLabels: { field: 'Field', seo: 'SEO', crm: 'CRM', books: 'Books', pm: 'Properties', concierge: 'Concierge' },
    appAvailable: () => true, appHome, currentPath: `/${toolkitKey}/${slug}`, currentUrl: `/${toolkitKey}/${slug}?project=7`,
    settingsPages: [], locations: [{ code: 1017818, short: 'Richmond, KY' }, { code: 1018571, short: 'Lexington, KY' }],
    locationName: () => 'Richmond, KY', uiMode: 'advanced', priceHint, showPrices, plainPrices,
  };
  const body = await ejs.renderFile(path.join(root, 'views', view === 'tool' ? 'tool.ejs' : `tools/${view}.ejs`), locals);
  return ejs.renderFile(path.join(root, 'views/layout.ejs'), { ...locals, body });
}

const pages = new Map();
for (const [name, tk, slug, view] of shots) pages.set(`/${tk}/${slug}`, await renderPage(tk, slug, view));

const server = createServer(async (req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (u.pathname.startsWith('/static/') && !u.pathname.includes('..')) {
    const file = u.pathname.slice(8);
    res.setHeader('Content-Type', file.endsWith('.css') ? 'text/css' : file.endsWith('.js') ? 'text/javascript' : 'image/svg+xml');
    res.end(file === 'sw-register.js' ? '' : await readFile(path.join(root, 'public', file)));
    return;
  }
  const html = pages.get(u.pathname);
  if (!html) { res.writeHead(404); res.end('no'); return; }
  res.setHeader('Content-Type', 'text/html');
  res.end(html);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
fs.mkdirSync(outDir, { recursive: true });
const phone = await launchPhone({ width: 1280, height: 800, mobile: false, scale: 1 });
if (!phone) { server.close(); throw new Error('Chrome did not start'); }
try {
  for (const [vp, w, h, mobile] of viewports) {
    await phone.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile });
    await phone.send('Emulation.setTouchEmulationEnabled', { enabled: mobile, maxTouchPoints: 5 });
    for (const [name, tk, slug] of shots) {
      await phone.open(`${base}/${tk}/${slug}`, 500);
      const png = await phone.screenshot();
      const file = path.join(outDir, `${phase}-${name}-${vp}.png`);
      fs.writeFileSync(file, png);
      console.log(file);
    }
  }
} finally {
  await phone.close();
  server.close();
}
