// test/r13-photos.phone.test.js — round 13, track 6: every page this track touched works on a phone. A real 390x844
// render in headless Chrome (scripts/lib/cdp-phone.mjs, skipped when Chrome is not installed): no sideways scroll on
// the Feed in all three new views (grid, list, timeline) and Starred, the Photos page (job, with the ZIP and social
// panels), the photo page (with the social, transcript and translate pieces), the camera (Scan mode open) and the
// Photo AI page (proposal cards and thread translation); bottom tabs still fixed. Desktop keeps the rail.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { dbAvailable, resetTables } from './helpers.js';

process.env.ANTHROPIC_API_KEY = 'test-key-not-real';
process.env.AI_INPUT_USD_PER_MILLION = '3';
process.env.AI_OUTPUT_USD_PER_MILLION = '15';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const photos = await import('../src/field/photos.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');
const hasChrome = fs.existsSync(DEFAULT_CHROME);

let app;
before(async () => { assert.ok(ok, 'test database must be available'); await resetTables(); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });

const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
const LONG = 'Very long caption without spaces '.repeat(3) + 'Supercalifragilisticexpialidocious-ridge-cap-replacement-north-slope-'.repeat(3);

test('390px: no sideways scroll on the Feed (grid, list, timeline, starred), Photos, photo, camera and Photo AI pages', { skip: hasChrome ? false : `Chrome not found at ${DEFAULT_CHROME}` }, async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'phone@example.com', password: 'longenough123', workspaceName: 'WS phone' });
  await q("UPDATE workspaces SET plan='internal' WHERE id=?", [workspaceId]);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'phone.example']);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const job = await field.createJobTx(scope, { customer_name: 'Ada Alder', address: '1 Very Long Street Name That Keeps Going, Richmond KY' });
  const shots = [];
  for (const stage of ['before', 'after']) shots.push(await photos.insertPhoto(scope, { client_uuid: crypto.randomUUID(), job_id: job.id, stage, thumb: JPEG, caption: LONG, taken_at: '2026-10-04T15:00:00Z' }));
  await photos.createPair(scope, { before_photo_id: shots[0].id, after_photo_id: shots[1].id });
  await photos.addComment(scope, { photo_id: shots[1].id, body: LONG });
  const video = await photos.insertPhoto(scope, { client_uuid: crypto.randomUUID(), job_id: job.id, kind: 'video', stage: 'during', thumb: JPEG });
  await q("INSERT INTO field_stars (workspace_id, project_id, user_id, kind, ref_id) VALUES (?,?,?,'job',?),(?,?,?,'photo',?)", [workspaceId, p.insertId, userId, job.id, workspaceId, p.insertId, userId, shots[0].id]);
  await q("INSERT INTO field_ai_proposals (workspace_id, project_id, job_id, kind, items) VALUES (?,?,?,'checklist',?)", [workspaceId, p.insertId, job.id, JSON.stringify([LONG.slice(0, 150), 'Photo the ridge vent'])]);
  await q("INSERT INTO field_log (workspace_id, project_id, job_id, kind, said) VALUES (?,?,?,'note',?)", [workspaceId, p.insertId, job.id, LONG]);
  const session = signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const pid = p.insertId;
  const pages = [
    `/field/feed?project=${pid}&view=grid`, `/field/feed?project=${pid}&view=list`, `/field/feed?project=${pid}&view=timeline`, `/field/feed?project=${pid}&view=starred`,
    `/field/photos?project=${pid}&job=${job.id}`, `/field/photo?project=${pid}&id=${shots[1].id}`, `/field/photo?project=${pid}&id=${video.id}`,
    `/field/camera?project=${pid}`, `/field/photo-ai?project=${pid}&job_id=${job.id}`,
  ];
  const phone = await launchPhone({ width: 390, height: 844, mobile: false, scale: 1 });
  try {
    await phone.setCookies(base, { rh_session: session, rh_project: pid });
    for (const url of pages) {
      const m = await phone.open(base + url);
      assert.equal(m.overflow, false, `${url}: page scrolls sideways (${m.sw}px) ${JSON.stringify(m.offenders)}`);
      assert.ok(m.tabsVisible && m.tabsBottom === 844, `${url}: bottom tabs fixed to the bottom`);
    }
    // Primary field actions must be visible before scrolling past settings or job administration.
    for (const url of [pages[0], pages[4], '/field/job?project=' + pid + '&job=' + job.id + '&tab=photos']) {
      await phone.open(base + url);
      const image = await phone.evaluate("document.querySelector('.ph-pair-row img, .ph-cell img')?.getBoundingClientRect().toJSON()");
      assert.ok(image && image.top >= 0 && image.top + 80 < 765, url + ': a photo should be visible above the bottom tabs');
    }
    await phone.open(base + pages[0]);
    assert.equal(await phone.evaluate("document.querySelector('input[name=q]').checkVisibility()"), false, 'filters start collapsed');
    await phone.evaluate("document.querySelector('.photo-filters > summary').click()");
    assert.ok(await phone.evaluate("document.querySelector('input[name=q]').checkVisibility()"));
    await phone.open(base + pages[0] + '&stage=damage');
    assert.ok(await phone.evaluate("document.querySelector('.photo-filters summary').innerText.includes('1')"));
    const clear = await phone.evaluate("document.querySelector('.photo-clear').href");
    await phone.open(clear);
    assert.ok(await phone.evaluate("document.querySelector('.ph-pair-row img, .ph-cell img') !== null"));
    await phone.open(base + pages[7]);
    const camera = await phone.evaluate("({ frame: document.querySelector('.cam-view').getBoundingClientRect().height, shutter: document.querySelector('.cam-shutter').getBoundingClientRect().bottom })");
    assert.ok(camera.frame >= 350 && camera.shutter < 785, 'portrait framing and shutter should both fit: ' + JSON.stringify(camera));
    await phone.send('Page.addScriptToEvaluateOnNewDocument', { source: `window.SpeechRecognition = class {
      start() {}
      stop() { setTimeout(() => {
        const words = [{ transcript: 'Replace the drip edge.' }];
        words.isFinal = true;
        this.onresult({ resultIndex: 0, results: [words] });
        this.onend();
      }, 80); }
      abort() {}
    }` });
    await phone.open(base + '/field/camera?project=' + pid + '&job_id=' + job.id + '#walkthrough-notes');
    await phone.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
    await phone.evaluate(`(() => { const input = document.querySelector('#walkthrough-notes textarea'); input.value = 'North eave needs flashing.'; input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await phone.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    // The textarea arrives before the deferred walkthrough script restores
    // the offline draft. Check the destination after that script has run.
    const restored = phone.waitForEvent('Page.domContentEventFired');
    await phone.evaluate("document.querySelector('[data-walkthrough-dictate]').click(); document.querySelector('[data-review-walkthrough]').click()");
    assert.ok(await restored, 'photo review loaded');
    assert.equal(await phone.evaluate('location.pathname'), '/field/photo-ai');
    assert.equal(await phone.evaluate("new URLSearchParams(location.search).get('job_id')"), String(job.id));
    assert.equal(await phone.evaluate("document.querySelector('[data-walkthrough] textarea').value"), 'North eave needs flashing. Replace the drip edge.');
    assert.ok(await phone.evaluate("document.querySelectorAll('[data-walkthrough] input[name=photo_ids]').length") > 0);
    // the camera with Scan mode open (the scan sheet is visible) still fits
    await phone.open(`${base}/field/camera?project=${pid}`);
    const scan = await phone.evaluate("(() => { const b = document.querySelector('[data-cam=\"mode\"][value=\"scan\"]'); b.click(); const s = document.querySelector('[data-cam=\"scan\"]'); return { hidden: s.hidden, sw: document.documentElement.scrollWidth, vw: innerWidth }; })()");
    assert.equal(scan.hidden, false, 'Scan mode shows its panel');
    assert.ok(scan.sw <= scan.vw, `camera in Scan mode scrolls sideways (${scan.sw}px)`);
    await phone.send('Emulation.setDeviceMetricsOverride', { width: 844, height: 390, deviceScaleFactor: 1, mobile: true });
    await phone.open(base + pages[7]);
    const landscape = await phone.evaluate("({ width: document.documentElement.scrollWidth, shutter: document.querySelector('.cam-shutter').getBoundingClientRect().toJSON() })");
    assert.ok(landscape.width <= 844 && landscape.shutter.top >= 0 && landscape.shutter.bottom < 385,
      'landscape shutter is reachable without scrolling: ' + JSON.stringify(landscape));
    await phone.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    for (const url of [pages[0], pages[5]]) {
      const d = await phone.open(base + url);
      assert.equal(d.tabsVisible, false, `${url}: no bottom tabs on desktop`);
      assert.equal(await phone.evaluate("getComputedStyle(document.querySelector('.rail')).display"), 'grid', `${url}: rail on desktop`);
    }
  } finally { await phone.close(); }
});
