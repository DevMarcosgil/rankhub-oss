// r13-seo acceptance: the pages this track changed work on a phone. A real 390x844 render in headless Chrome:
// Position Tracking (overview with the ZIP panel open, Paid positions, Market share) and Alerts & Digests (Rankings and
// the threshold form) never scroll sideways. Then the same pages at 1280 px keep the desktop layout.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { tenant } = await import('./r13-seo.fixture.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');

let app;
before(async () => { assert.ok(ok, 'test DB required'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });

test('390px: position-tracking and pr-alerts never scroll sideways; 1280px keeps the desktop layout', async () => {
  assert.ok(fs.existsSync(DEFAULT_CHROME), `Chrome is needed for the 390px check (${DEFAULT_CHROME})`);
  await resetTables();
  const t = await tenant(app, 'r13phone@example.com', { settings: { service_areas: { cities: ['Berea KY', 'Paint Lick KY', 'Mount Vernon KY', 'Irvine KY'], zips: ['40475', '40403', '40461', '40391', '40356'] } } });
  const p = t.projectId;
  const today = new Date().toISOString().slice(0, 10);
  const long = 'emergency storm damage roof leak repair for commercial flat roofs richmond kentucky';
  for (const [i, kw] of ['roof repair', long, 'metal roofing'].entries()) {
    const k = await q('INSERT INTO keywords (project_id, keyword, location_code, device, volume, loc_name) VALUES (?, ?, 1017874, "desktop", ?, ?)', [p, kw, 100 + i, i === 1 ? '40475,Kentucky,United States' : '']);
    await q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, location_code, device, position, url, top10, paid_position, serp_features) VALUES (?, ?, ?, ?, 1017874, "desktop", ?, ?, ?, 2, ?)', [p, today, k.insertId, kw, 3 + i, 'https://acmeroofing.example/a-very-long-landing-page-path/for-roof-repair-in-richmond-kentucky/', JSON.stringify([{ rank: 1, domain: 'averyveryverylongcompetitordomainname-roofing.example' }, { rank: 3 + i, domain: 'acmeroofing.example' }]), JSON.stringify({ paid: true, paid_position: 2, paid_url: 'https://www.acmeroofing.example/roof-repair-richmond-ky/?utm_source=google&utm_medium=cpc', paid_top: [{ rank: 1, domain: 'averyveryverylongcompetitordomainname-roofing.example' }, { rank: 2, domain: 'acmeroofing.example' }] })]);
    await q('INSERT INTO rank_alerts (workspace_id, project_id, keyword_id, keyword, location, device, kind, from_pos, to_pos, delta, run_date, base_date) VALUES (?, ?, ?, ?, "ZIP 40475", "desktop", "drop", 1, 9, -8, ?, ?)', [t.workspaceId, p, k.insertId, kw, today, today]);
  }
  await q('INSERT INTO competitor_watch (project_id, domain) VALUES (?, "averyveryverylongcompetitordomainname-roofing.example")', [p]);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const pages = [`/seo/position-tracking?project=${p}`, `/seo/position-tracking?project=${p}&tab=paid`, `/seo/position-tracking?project=${p}&tab=share-of-voice`, `/pr/alerts?project=${p}`];
  const token = t.cookie.split('=').slice(1).join('=');
  const phone = await launchPhone({ width: 390, height: 844, mobile: false, scale: 1 });
  try {
    await phone.setCookies(base, { rh_session: token, rh_project: p });
    for (const path of pages) {
      const m = await phone.open(base + path);
      // Open the ZIP panel this track added (table filter popovers and shell menus stay as a user would see them) and measure again: an open panel must fit too.
      const opened = await phone.evaluate(`(() => { document.querySelectorAll('details.pt-zip').forEach((d) => { d.open = true; }); return true; })()`);
      assert.ok(opened);
      const m2 = await phone.evaluate((await import('../scripts/lib/cdp-phone.mjs')).MEASURE(390));
      for (const x of [m, m2]) {
        assert.equal(x.overflow, false, `${path} scrolls sideways at 390px (${x.sw}px) ${JSON.stringify(x.offenders)}`);
        assert.deepEqual(x.offenders, [], `${path} offenders`);
      }
      assert.ok(m.tabsVisible, `${path}: the phone bottom tabs are visible`);
    }
  } finally { await phone.close(); }
  const desk = await launchPhone({ width: 1280, height: 900, mobile: false, scale: 1 });
  try {
    await desk.setCookies(base, { rh_session: token, rh_project: p });
    for (const path of pages) {
      const m = await desk.open(base + path);
      assert.equal(m.overflow, false, `${path} at 1280px (${m.sw}px) ${JSON.stringify(m.offenders)}`);
      assert.equal(m.tabsVisible, false, `${path}: no phone tabs on desktop`);
    }
  } finally { await desk.close(); }
});
