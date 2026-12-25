// scripts/shot.mjs - headless Chrome screenshots of the shell for before/after comparison.
// Usage: node scripts/shot.mjs <label> <baseUrl>   |   node scripts/shot.mjs --compare <labelA> <labelB>
// Needs the same SESSION_SECRET as the target server (the script signs its own session cookie) and
// B:/Claude/Work/rankhub-shots/seed.json = { userId, workspaceId, projectId } for a seeded workspace.
// Headless Chrome cannot carry a login cookie, so each page is fetched here with the cookie, saved as
// HTML with absolute /static URLs, and the saved file is screenshotted.
// SHOT_HIDE_SWITCHER=1 injects `.app-switcher{display:none}` into the saved HTML (layout untouched).
// Output: <SHOT_DIR>/<label>/*.{html,png} + hashes.json. Never committed (customer data may be on screen).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { signSession } from '../src/auth.js';

const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const OUT = process.env.SHOT_DIR || 'B:/Claude/Work/rankhub-shots';
const PAGES = ['/seo/dashboard', '/seo/domain-overview', '/crm/dashboard', '/crm/contacts', '/concierge/home', '/field/board', '/field/customers', '/pm/properties', '/pm/maintenance', '/pm/approvals', '/pm/inspections', '/pm/turns', '/pm/listing-prep', '/pm/showings', '/pm/keys', '/pm/leases', '/pm/rent-roll', '/settings', '/settings/apps', '/seo/design-system', '/seo/position-tracking', '/seo/site-audit', '/seo/site-audit?format=print', '/books/home', '/books/bank-review', '/books/bank-reconcile', '/books/payables', '/books/receipts', '/books/mileage', '/books/1099', '/books/budgets', '/books/forecast', '/books/recurring'];
// Simple mode (plan 1 Task 12): the SEO Simple home and the three setup steps. They need the seed user in Simple
// mode with a simple_profiles row; otherwise /seo redirects and they are reported missing, never shot as another page.
const SIMPLE = ['/seo', '/simple/setup?step=1', '/simple/setup?step=2', '/simple/setup?step=3'];
PAGES.push(...SIMPLE);

const hash = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const fileName = (p) => p.replace(/\?format=print$/, '_print').replace(/^\//, '').replace(/\//g, '_').replace(/\?step=(\d)$/, '-$1') || 'root';

// Books PR 4: the spec's screenshot labels bank-review and reconcile (books_bank-review, books_bank-reconcile). The seed
// workspace may have no bank account, so they are reported missing, never shot as another page.
// Books PR 5: payables and receipts (books_payables, books_receipts); the seed workspace may have no book.
// Books PR 6a: mileage and the 1099 summary (books_mileage, books_1099); the seed workspace may have no book.
// Books PR 7a: budgets, the cash forecast and recurring entries (books_budgets, books_forecast, books_recurring); the seed workspace may have no book.
const MAY_BE_MISSING = ['/seo/design-system', ...SIMPLE, '/books/home', '/books/bank-review', '/books/bank-reconcile', '/books/payables', '/books/receipts', '/books/mileage', '/books/1099', '/books/budgets', '/books/forecast', '/books/recurring'];
function readJson(file) {
  if (!fs.existsSync(file)) { console.error(`missing file: ${file}`); process.exit(2); }
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

if (process.argv[2] === '--compare') {
  const [a, b] = process.argv.slice(3);
  const ha = readJson(path.join(OUT, a, 'hashes.json'));
  const hb = readJson(path.join(OUT, b, 'hashes.json'));
  let bad = 0;
  for (const p of PAGES) {
    const x = ha[p]; const y = hb[p];
    let tag;
    if (!x && !y) tag = 'MISSING';
    else if (!x || !y) tag = 'NEW';
    else tag = x === y ? 'SAME' : 'DIFF';
    if (tag === 'DIFF' || tag === 'MISSING' || (tag === 'NEW' && !MAY_BE_MISSING.includes(p))) bad++;
    console.log(`${tag.padEnd(7)} ${p}`);
  }
  process.exit(bad ? 1 : 0);
}

const [label, base] = process.argv.slice(2);
if (!label || !base) { console.error('usage: shot.mjs <label> <baseUrl>'); process.exit(2); }
const seed = readJson(path.join(OUT, 'seed.json'));
// Realty field RF3: the owner portal is a token page; seed.json may carry ownerPortalPath = "/share/owner/<token>" for a
// seeded owner link (made on the property page). Without it the page is skipped, never reported as missing.
if (seed.ownerPortalPath && /^\/share\/owner\/[a-f0-9]{32}$/.test(seed.ownerPortalPath)) { PAGES.push(seed.ownerPortalPath); MAY_BE_MISSING.push(seed.ownerPortalPath); }
const token = signSession({ uid: seed.userId, wid: seed.workspaceId, sv: 0, exp: Date.now() + 3600000 });
const headers = { cookie: `rh_session=${token}; rh_project=${seed.projectId}` };
const dir = path.join(OUT, label);
fs.mkdirSync(dir, { recursive: true });
const hashes = {};
for (const p of PAGES) {
  let res; let finalUrl = base + p;
  try {
    res = await fetch(finalUrl, { headers, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) { finalUrl = new URL(res.headers.get('location'), base).href; res = await fetch(finalUrl, { headers, redirect: 'manual' }); }
  } catch (e) { console.error(`FAIL ${p}: fetch error ${e.cause?.code || e.message} (${finalUrl})`); process.exit(1); }
  if (SIMPLE.includes(p) && new URL(finalUrl).pathname !== new URL(base + p).pathname) { console.log(`missing ${p} (seed user is not in Simple mode or has no profile)`); continue; }
  if (new URL(finalUrl).pathname.startsWith('/login')) { console.error(`FAIL ${p}: session rejected (${finalUrl})`); process.exit(1); }
  if (res.status !== 200) {
    if (MAY_BE_MISSING.includes(p)) { console.log(`missing ${p} (${res.status})`); continue; }
    console.error(`FAIL ${p}: status ${res.status} (${finalUrl})`); process.exit(1);
  }
  let html = await res.text();
  html = html.replaceAll('href="/static/', `href="${base}/static/`).replaceAll('src="/static/', `src="${base}/static/`).replaceAll('url(/static/', `url(${base}/static/`);
  if (process.env.SHOT_HIDE_SWITCHER) html = html.replace('</head>', '<style>.app-switcher{display:none}</style></head>');
  const htmlFile = path.join(dir, fileName(p) + '.html');
  const png = path.join(dir, fileName(p) + '.png');
  fs.rmSync(png, { force: true });
  fs.writeFileSync(htmlFile, html);
  const r = spawnSync(CHROME, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--window-size=1440,900', '--virtual-time-budget=5000', `--screenshot=${png}`, pathToFileURL(htmlFile).href], { stdio: 'pipe', timeout: 60000 });
  if (r.error || r.status !== 0 && !fs.existsSync(png)) { console.error(`chrome failed for ${p}: ${r.error ? r.error.message : 'exit ' + r.status}`); process.exit(1); }
  if (!fs.existsSync(png)) { console.error(`no shot for ${p}: ${r.stderr}`); process.exit(1); }
  hashes[p] = hash(png);
  console.log(`shot ${p} -> ${path.basename(png)}`);
}
fs.writeFileSync(path.join(dir, 'hashes.json'), JSON.stringify(hashes, null, 2));
