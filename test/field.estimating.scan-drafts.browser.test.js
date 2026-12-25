// Import an open RoomPlan capture, keep it as a draft, reopen it, and check the sketch on a phone.
// Chrome stands in for the page. It does not run the iPhone RoomPlan capture.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-scan-draft-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const est = await import('../src/field/estimating.js');
const { readGla } = await import('../src/field/estimate-gla.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');
const { config } = await import('../src/config.js');
const hasChrome = fs.existsSync(DEFAULT_CHROME);

let app;
before(async () => { assert.ok(ok, 'private test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });

function surf(id, w, h, x, y, z, a, extra = {}) {
  const c = Math.cos(a); const s = Math.sin(a);
  return { id, dims: [w, h, 0.1], t: [c, 0, s, 0, 0, 1, 0, 0, -s, 0, c, 0, x, y, z, 1], ...extra };
}
const OPEN = { walls: [surf('N', 4, 2.5, 2, 1.25, 0, 0), surf('S', 4, 2.5, 2, 1.25, 3, 0)], objects: [{ category: 'chair' }] };
const OPEN_B = { walls: [surf('E', 3, 2.5, 4, 1.25, 1.5, Math.PI / 2)], objects: [{ category: 'sofa' }] };
const CLOSED = {
  walls: [surf('N', 4, 2.5, 2, 1.25, 0, 0), surf('S', 4, 2.5, 2, 1.25, 3, 0), surf('E', 3, 2.5, 4, 1.25, 1.5, Math.PI / 2), surf('W', 3, 2.5, 0, 1.25, 1.5, Math.PI / 2)],
  doors: [surf('D1', 0.9, 2.0, 1, 1.0, 3, 0, { parent: 'S' })],
  windows: [surf('W1', 1.2, 1.0, 4, 1.5, 1.5, Math.PI / 2)],
  objects: [{ category: 'toilet' }],
};

test('open scan becomes a draft, survives reopen, and a closed scan still places', { skip: hasChrome ? false : `Chrome not found at ${DEFAULT_CHROME}`, timeout: 180000 }, async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'draft-ui@example.com', password: 'longenough123', workspaceName: 'Draft UI' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'draft-ui.example']);
  const projectId = Number(p.insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner' };
  const job = await field.createJobTx(scope, { customer_name: 'Synthetic', address: '1 Test Road' });
  const e = await est.createEstimate(scope, { job_id: job.id, name: 'Open walls', kind: 'structure' });
  const money = async () => {
    const [row] = await q('SELECT totals, audit FROM field_estimates WHERE id=? AND workspace_id=?', [e.id, workspaceId]);
    const areas = await q('SELECT id, quantities FROM field_estimate_areas WHERE estimate_id=? AND workspace_id=?', [e.id, workspaceId]);
    const items = await q('SELECT id, totals FROM field_estimate_items WHERE estimate_id=? AND workspace_id=?', [e.id, workspaceId]);
    return JSON.stringify({ totals: row.totals, audit: row.audit, areas, items });
  };
  const drafts = async () => {
    const rows = await q('SELECT data FROM field_estimate_sketches WHERE estimate_id=? AND workspace_id=?', [e.id, workspaceId]);
    const data = rows[0] ? (typeof rows[0].data === 'string' ? JSON.parse(rows[0].data) : rows[0].data) : { scan_drafts: [] };
    return data.scan_drafts || [];
  };
  const before = await money();

  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const appUrl = config.appUrl; config.appUrl = base;
  const phone = await launchPhone({ width: 390, height: 844, mobile: true, scale: 1, args: [
    '--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=127.0.0.1;localhost;[::1]',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost', '--disable-quic',
  ] });
  const waitFor = async (expression, label) => {
    for (let i = 0; i < 80; i++) { if (await phone.evaluate(expression)) return; await sleep(100); }
    const seen = await phone.evaluate(`({ msg: document.getElementById('sk-msg')?.textContent || '', hold: document.getElementById('sk-draft-hold-msg')?.textContent || '', note: document.getElementById('sk-scan-note')?.textContent || '' })`).catch((e) => String(e));
    assert.fail(`${label} :: ${JSON.stringify(seen)}`);
  };
  const openDrawingTools = async () => {
    await phone.evaluate(`(() => {
      const more = document.getElementById('sk-more-draw-tools');
      if (!more.open) more.querySelector('summary').click();
      return true;
    })()`);
    assert.equal(await phone.evaluate(`document.querySelector('label[for="sk-scan-file"]').checkVisibility()`), true, 'More drawing tools exposes Import scan');
  };
  const importFile = async (scan) => {
    await openDrawingTools();
    return phone.evaluate(`(() => {
    const input = document.getElementById('sk-scan-file');
    const dt = new DataTransfer();
    dt.items.add(new File([${JSON.stringify(JSON.stringify(scan))}], 'scan.json', { type: 'application/json' }));
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  };
  const layout = () => phone.evaluate(`(() => {
    const ribbon = document.getElementById('sk-toolbar');
    const buttons = [...ribbon.querySelectorAll('button, label.sk-btn')].filter((b) => b.checkVisibility && b.checkVisibility());
    ribbon.scrollIntoView({ block: 'center' });
    const canvas = document.querySelector('#sk-root canvas');
    const bounds = (node) => {
      const r = node.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
    };
    const primary = [...ribbon.querySelectorAll('.sk-primary-tools button, #sk-more-draw-tools > summary')].map((node) => ({ ...bounds(node), visible: node.checkVisibility() }));
    const overlaps = primary.some((a, i) => primary.slice(i + 1).some((b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1));
    return {
      viewport: { width: innerWidth, height: innerHeight, documentWidth: document.documentElement.scrollWidth },
      ribbon: bounds(ribbon), primary, overlaps,
      moreOpen: document.getElementById('sk-more-draw-tools').open,
      short: buttons.filter((b) => b.getBoundingClientRect().height < 36).length,
      canvasH: canvas ? canvas.clientHeight : 0,
      touch: canvas ? getComputedStyle(canvas).touchAction : '',
      saveDisabled: document.getElementById('sk-save').disabled,
    };
  })()`);
  const assertResponsiveTools = async (box, orientation) => {
    assert.equal(box.moreOpen, false, orientation + ': advanced tools start behind More');
    assert.equal(box.primary.length, 5, orientation + ': four primary tools and More remain available');
    assert.ok(box.viewport.documentWidth <= box.viewport.width, orientation + ': no horizontal page overflow');
    assert.ok(box.ribbon.left >= 0 && box.ribbon.right <= box.viewport.width, orientation + ': ribbon fits the viewport');
    for (const button of box.primary) {
      assert.equal(button.visible, true, orientation + ': primary tools remain visible');
      assert.ok(button.width >= 44 && button.height >= 44, orientation + ': primary targets remain at least 44px');
      assert.ok(button.left >= box.ribbon.left && button.right <= box.ribbon.right && button.top >= box.ribbon.top && button.bottom <= box.ribbon.bottom, orientation + ': primary tools stay inside the ribbon');
      assert.ok(button.left >= 0 && button.right <= box.viewport.width && button.top >= 0 && button.bottom <= box.viewport.height, orientation + ': primary tools are reachable in the viewport');
    }
    assert.equal(box.overlaps, false, orientation + ': primary tools do not overlap');
    await openDrawingTools();
    const imported = await phone.evaluate(`(() => {
      const label = document.querySelector('label[for="sk-scan-file"]');
      label.scrollIntoView({ block: 'center' });
      const r = label.getBoundingClientRect();
      return { open: document.getElementById('sk-more-draw-tools').open, visible: label.checkVisibility(), left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height, viewportWidth: innerWidth, viewportHeight: innerHeight, documentWidth: document.documentElement.scrollWidth };
    })()`);
    assert.equal(imported.open, true, orientation + ': clicking More opens the scan controls');
    assert.equal(imported.visible, true, orientation + ': Import scan is visible');
    assert.ok(imported.width >= 44 && imported.height >= 44, orientation + ': Import scan remains a 44px target');
    assert.ok(imported.left >= 0 && imported.right <= imported.viewportWidth && imported.top >= 0 && imported.bottom <= imported.viewportHeight, orientation + ': Import scan fits in the viewport');
    assert.ok(imported.documentWidth <= imported.viewportWidth, orientation + ': expanded tools do not overflow the page');
    await phone.evaluate("document.querySelector('#sk-more-draw-tools > summary').click(); true");
    assert.equal(await phone.evaluate("document.getElementById('sk-more-draw-tools').open"), false, orientation + ': More closes after use');
  };
  try {
    await phone.setCookies(base, { rh_session: session(userId, workspaceId), rh_project: projectId });
    await phone.open(`${base}/field/estimate?project=${projectId}&id=${e.id}&tab=sketch&kind=floor`, 1500);
    await waitFor(`!!document.getElementById('sk-scan-file')`, 'sketch opened');
    let box = await layout();
    await assertResponsiveTools(box, 'portrait');
    assert.equal(box.short, 0, 'portrait actions stay tall enough to tap');
    assert.ok(box.canvasH >= 180, `portrait canvas ${box.canvasH}`);
    assert.equal(box.touch, 'none', 'pan and zoom stay on the drawing');
    assert.equal(box.saveDisabled, true);
    await phone.send('Emulation.setDeviceMetricsOverride', { width: 844, height: 390, deviceScaleFactor: 1, mobile: true });
    await sleep(250);
    box = await layout();
    await assertResponsiveTools(box, 'landscape');
    assert.equal(box.short, 0, 'landscape actions stay tall enough to tap');
    assert.ok(box.canvasH >= 160, `landscape canvas ${box.canvasH}`);
    assert.equal(box.touch, 'none');
    await phone.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await sleep(200);

    await importFile(OPEN);
    await waitFor(`document.getElementById('sk-msg').textContent.includes('Saved draft')`, 'open walls save a draft');
    const msg = await phone.evaluate(`document.getElementById('sk-msg').textContent`);
    assert.match(msg, /not close into a room/);
    assert.match(msg, /unchanged/);
    assert.equal(await phone.evaluate(`document.getElementById('sk-save').disabled`), true, 'a draft is not an unsaved room');
    assert.equal(await money(), before, 'draft save does not change quantities or money');
    assert.equal((await readGla(scope, e.id)).report.total_sf, 0);
    let saved = await drafts();
    assert.equal(saved.length, 1);
    assert.equal(JSON.stringify(saved).includes('chair'), false);
    const url = await phone.evaluate('location.href');

    await phone.open(url);
    await waitFor(`document.getElementById('sk-draft-list')?.textContent.includes('Incomplete scan')`, 'reopen shows the draft');
    assert.equal(await phone.evaluate(`document.getElementById('sk-draft-list').textContent.includes('chair')`), false);
    assert.equal(await phone.evaluate(`document.querySelector('[data-draft-place]').disabled`), true, 'an open draft cannot be placed');

    await q('UPDATE users SET role=? WHERE id=? AND workspace_id=?', ['viewer', userId, workspaceId]);
    await phone.open(url);
    await waitFor(`document.getElementById('sk-scan-file')`, 'viewer can look');
    await importFile(OPEN_B);
    await waitFor(`document.getElementById('sk-msg').textContent.includes('read-only')`, 'viewer is told the capture was not saved');
    assert.equal((await drafts()).length, 1);

    await q('UPDATE users SET role=? WHERE id=? AND workspace_id=?', ['owner', userId, workspaceId]);
    await phone.open(url);
    await waitFor(`document.getElementById('sk-draft-list')?.textContent.includes('Incomplete scan')`, 'owner sees the draft again');
    await q('UPDATE field_estimates SET revision=revision+1 WHERE id=? AND workspace_id=?', [e.id, workspaceId]);
    await importFile(OPEN_B);
    await waitFor(`document.getElementById('sk-msg').textContent.includes('not saved')`, 'stale revision keeps the capture');
    assert.match(await phone.evaluate(`document.getElementById('sk-msg').textContent`), /not saved/i);
    assert.equal(await phone.evaluate(`document.getElementById('sk-draft-hold').hidden`), false);
    assert.equal(await phone.evaluate(`!!document.getElementById('sk-draft-export') && !!document.getElementById('sk-draft-retry')`), true);
    assert.equal((await drafts()).length, 1, 'the rejected save did not write a second draft');
    assert.equal(await money(), before);

    await phone.open(url);
    await waitFor(`document.getElementById('sk-scan-file')`, 'reloaded after the conflict');
    await phone.evaluate(`(() => {
      window.realFetch = window.fetch;
      window.fetch = async (url, opts) => {
        if (opts && opts.method === 'POST' && String(opts.body || '').includes('scan-draft-save')) {
          await new Promise((resolve) => { window.releaseDraft = resolve; });
        }
        return window.realFetch(url, opts);
      };
      return true;
    })()`);
    await importFile(OPEN_B);
    await importFile(OPEN_B);
    await waitFor(`typeof window.releaseDraft === 'function'`, 'first draft save is held');
    assert.match(await phone.evaluate(`document.getElementById('sk-msg').textContent`), /already in progress|Saving|draft/i);
    await phone.evaluate('window.releaseDraft(); true');
    await waitFor(`document.getElementById('sk-msg').textContent.includes('Saved draft')`, 'one of the two clicks saved');
    saved = await drafts();
    assert.equal(saved.length, 2, 'the second click did not create a third draft');
    assert.equal(await money(), before);
    await phone.evaluate('window.fetch = window.realFetch; true');

    const [rev] = await q('SELECT revision FROM field_estimates WHERE id=?', [e.id]);
    await est.setLocked(scope, { id: e.id, revision: Number(rev.revision) }, true);
    await importFile(OPEN);
    await waitFor(`document.getElementById('sk-msg').textContent.includes('not saved')`, 'a locked estimate refuses the capture');
    const lockedMsg = await phone.evaluate(`document.getElementById('sk-msg').textContent`);
    assert.match(lockedMsg, /locked/i);
    assert.match(lockedMsg, /not saved/i);
    assert.doesNotMatch(lockedMsg, /Saved draft/);
    assert.equal(await phone.evaluate(`document.getElementById('sk-draft-hold').hidden`), false);
    assert.equal((await drafts()).length, 2);
    const [lockedRev] = await q('SELECT revision FROM field_estimates WHERE id=?', [e.id]);
    await est.setLocked(scope, { id: e.id, revision: Number(lockedRev.revision) }, false);

    await phone.open(url);
    await waitFor(`document.getElementById('sk-scan-file')`, 'unlocked page');
    await importFile(CLOSED);
    await waitFor(`document.getElementById('sk-msg').textContent.includes('Scanned room placed: 4 walls')`, 'a closed scan still places a room');
    assert.equal(await phone.evaluate(`document.getElementById('sk-save').disabled`), false, 'the placed room is unsaved');
    await phone.evaluate(`document.getElementById('sk-save').click(); true`);
    await waitFor(`document.getElementById('sk-msg').textContent.startsWith('Saved.')`, 'placed room saved');
    const areas = await q('SELECT name FROM field_estimate_areas WHERE estimate_id=? AND workspace_id=?', [e.id, workspaceId]);
    assert.equal(areas.length, 1);
    assert.equal(areas[0].name, 'Scanned room');
    assert.equal((await drafts()).length, 2, 'saving the room leaves the drafts in place');

    await phone.send('Page.addScriptToEvaluateOnNewDocument', { source: `
      window.scanCalls = 0;
      window.Capacitor = { isNativePlatform: () => true, Plugins: { RoomScan: {
        isSupported: async () => ({ supported: true }),
        scan: () => { window.scanCalls++; return new Promise((resolve) => { window.finishScan = resolve; }); }
      } } };
    ` });
    await phone.open(url);
    await openDrawingTools();
    await waitFor(`document.getElementById('sk-scan-room') && document.getElementById('sk-scan-room').hidden === false`, 'cancel path shows Scan room');
    await phone.evaluate(`document.getElementById('sk-scan-room').click(); document.getElementById('sk-scan-room').click(); true`);
    assert.equal(await phone.evaluate('window.scanCalls'), 1, 'a second tap does not start another capture');
    await phone.evaluate('window.finishScan({ cancelled: true }); true');
    await waitFor(`document.getElementById('sk-msg').textContent.includes('cancelled')`, 'cancel is reported');
    assert.equal(await phone.evaluate(`document.getElementById('sk-save').disabled`), true, 'cancel does not dirty the plan');
    assert.equal((await drafts()).length, 2, 'cancel does not write a draft');
    assert.doesNotMatch(await phone.evaluate(`document.getElementById('sk-msg').textContent`), /Saved draft|placed/);
  } finally {
    config.appUrl = appUrl;
    await phone.close();
  }
});
