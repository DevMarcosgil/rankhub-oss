// Semrush backlink export import: parser (UI CSV + API semicolon text), store as source 'semrush-export',
// merge into the backlink list with the source labelled, and the CLI script.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { UI_REFDOMAINS } from './semrush-export.fixture.js';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

delete process.env.DATAFORSEO_LOGIN;
delete process.env.DATAFORSEO_PASSWORD;
delete process.env.SEMRUSH_API_KEY;

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const sx = await import('../src/data/semrush-export.js');
const bridge = await import('../src/data/bridge.js');

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(async () => { await resetTables(); });

async function signup() {
  // SaaS forms need the CSRF handshake (helpers.createBrowser), like every other route test since PR #11.
  const browser = createBrowser(app);
  await browser.post('/signup', { email: 's@example.com', password: 'longenough123', name: 'S', workspace: 'S Co' });
  await browser.post('/projects/new', { domain: 'acmeroofing.example', name: 'Acme Roofing', location_code: '2840' });
  return { cookie: browser.cookie(), project: await one('SELECT * FROM projects'), workspace: await one('SELECT * FROM workspaces') };
}

test('stored rows carry source semrush-export, merge into the referring-domain list labelled "Semrush export", and replace on re-import', async () => {
  const s = await signup();
  let r = await sx.storeSemrushExport({ workspaceId: s.workspace.id, domain: 'acmeroofing.example', filename: 'crr.csv', text: UI_REFDOMAINS + '9,acmeroofing.example,4,,,,\n' });
  assert.equal(r.ok, true);
  assert.equal(r.stored, 3, 'the target itself is never stored as its own referrer');
  const rows = await q('SELECT root_domain, source, backlinks, authority FROM link_rows ORDER BY root_domain');
  assert.deepEqual(rows.map((x) => `${x.root_domain}:${x.source}:${x.backlinks}:${x.authority}`), ['kyrealtors.com:semrush-export:5:22', 'polva.shop:semrush-export:492:3', 'superpages.com:semrush-export:10:47']);
  const log = await one('SELECT * FROM link_imports');
  assert.equal(log.source, 'semrush-export');
  assert.equal(log.rows_stored, 3);

  const ctx = { workspace: s.workspace, project: s.project, projects: [s.project] };
  const extra = await bridge.fetchExtraLists(ctx, 'acmeroofing.example', {});
  assert.deepEqual(extra.lists.map((l) => l.source), ['semrush-export']);
  const merged = bridge.mergeReferringDomains([{ source: 'dataforseo', rows: [{ domain: 'superpages.com', backlinks: 3, authority: 50 }] }, ...extra.lists]);
  const sp = merged.find((m) => m.domain === 'superpages.com');
  assert.deepEqual(sp.sources.map((x) => bridge.LABELS[x]), ['DataForSEO', 'Semrush export']);
  assert.equal(sp.backlinks, 10, 'max across sources, never a sum');
  assert.equal(merged.length, 3);
  const rungs = await bridge.linkSources(ctx, 'acmeroofing.example');
  const rung = rungs.find((x) => x.key === 'semrush-export');
  assert.equal(rung.available, true);
  assert.match(rung.note, /3 linking domains/);

  r = await sx.storeSemrushExport({ workspaceId: s.workspace.id, domain: 'acmeroofing.example', filename: 'crr2.csv', text: 'Domain,Backlinks\nbbb.org,2\n' });
  assert.equal(r.stored, 1);
  assert.deepEqual((await q('SELECT root_domain FROM link_rows WHERE source = "semrush-export"')).map((x) => x.root_domain), ['bbb.org']);
  r = await sx.storeSemrushExport({ workspaceId: s.workspace.id, domain: 'acmeroofing.example', text: 'Domain,Backlinks\nyelp.com,1\n', replace: false });
  assert.equal((await q('SELECT COUNT(*) AS n FROM link_rows WHERE source = "semrush-export"'))[0].n, 2);
});

test('imported rows answer only for the domain they were imported for', async () => {
  const s = await signup();
  await sx.storeSemrushExport({ workspaceId: s.workspace.id, domain: 'acmeroofing.example', text: UI_REFDOMAINS });
  const ctx = { workspace: s.workspace, project: s.project, projects: [s.project] };
  const extra = await bridge.fetchExtraLists(ctx, 'competitor.com', {});
  assert.equal(extra.lists.length, 0, 'rows belong to the domain they were imported for');
});
