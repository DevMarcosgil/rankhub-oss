// Read-only page audit against a DISPOSABLE private test database. No workers or provider calls.
// TEST_DATABASE_URL=mysql://.../rankhub_test_<name> node scripts/site-audit.mjs <output.json>
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { load } from 'cheerio';
if (!/^rankhub_test_[a-z0-9_]+$/i.test(new URL(process.env.TEST_DATABASE_URL || 'mysql://localhost/missing').pathname.slice(1))) throw new Error('Explicit private rankhub_test_<name> database required');
const outbound = [];
function deny(input) {
  let target = 'unknown';
  try { const u = new URL(typeof input === 'string' || input instanceof URL ? input : input.url || `${input.protocol || 'https:'}//${input.hostname || input.host}${input.path || '/'}`); target = u.origin + u.pathname; } catch {}
  outbound.push(target);
  throw new Error('Audit blocked outbound HTTP');
}
globalThis.fetch = async (input) => deny(input);
http.request = https.request = http.get = https.get = deny;
const { ensureTestDb, resetTables } = await import('../test/helpers.js');
const { q, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { allTools, SETTINGS_PAGES } = await import('../src/ia.js');
await ensureTestDb();
await resetTables();
const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'audit@example.test', password: 'synthetic-audit-only-123', workspaceName: 'Audit Fixture', plan: 'internal' });
const p = await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [workspaceId, 'Audit project', 'audit.example']);
const cookie = `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}`;
const app = await buildApp({ logger: false });
const report = { generated: new Date().toISOString(), scope: 'Local default flags, synthetic internal owner, empty records, no outbound HTTP', pages: [], anonymous: [], outbound };
const paths = [...new Set([...allTools().map(t => t.path), ...SETTINGS_PAGES.map(t => t.href || `/settings/${t.slug}`), '/overview', '/account', '/settings', '/marketplace'])];
try {
  for (const path of paths) {
    const start = performance.now();
    const r = await app.inject({ method: 'GET', url: `${path}?project=${p.insertId}`, headers: { cookie } });
    const $ = load(r.body);
    const main = $('main').length ? $('main') : $('body');
    const unlabeled = main.find('input:not([type=hidden]):not([type=submit]):not([type=button]),select,textarea').filter((_, el) => {
      const e = $(el), id = e.attr('id');
      if (e.closest('[hidden]').length) return false;
      return !e.attr('aria-label') && !e.attr('aria-labelledby') && !e.closest('label').length && !(id && $('label').filter((_, l) => $(l).attr('for') === id).length);
    }).map((_, el) => $(el).attr('name') || $(el).attr('id') || el.tagName).get();
    report.pages.push({ path, status: r.statusCode, location: r.headers.location || null, ms: Math.round(performance.now()-start), title: $('title').text(), h1: main.find('h1').length, unlabeled, error: r.statusCode >= 500 ? $('body').text().replace(/\s+/g,' ').slice(0,400) : undefined });
    const anon = await app.inject({ method: 'GET', url: `${path}?project=${p.insertId}`, headers: { accept: 'application/json' } });
    report.anonymous.push({ path, status: anon.statusCode });
  }
} finally {
  await app.close(); await closePool();
  fs.writeFileSync(process.argv[2] || '/tmp/rankhub-pages.json', JSON.stringify(report, null, 2)+'\n');
}
console.log(JSON.stringify({ pages:report.pages.length, statuses:report.pages.reduce((out,p)=>(out[p.status]=(out[p.status]||0)+1,out),{}), serverErrors:report.pages.filter(p=>p.status>=500).map(p=>p.path), outbound:outbound.length }));
