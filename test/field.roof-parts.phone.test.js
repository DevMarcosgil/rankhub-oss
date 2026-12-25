// test/field.roof-parts.phone.test.js - the Roof parts picker and the price / quantity boxes at 390px wide: no sideways scroll with the
// groups opened, and every control at least 24px (headless Chrome; skipped when Chrome is not installed).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';
import { seedRoofr } from './field.roofr3.fixture.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-roof-parts-phone-'));
process.env.FILE_STORAGE_DIR = STORE;
delete process.env.FILE_DRIVE_PARENT_ID;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const proposals = await import('../src/field/proposals.js');
const { launchPhone, DEFAULT_CHROME, MEASURE } = await import('../scripts/lib/cdp-phone.mjs');

let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(resetTables);

const hasChrome = fs.existsSync(DEFAULT_CHROME);
test('390px: the Roof parts picker, the price box and the quantity box fit, with no sideways scroll and controls of 24px or more', { skip: hasChrome ? false : `Chrome not found at ${DEFAULT_CHROME}` }, async () => {
  const t = await H.tenant();
  const f = await seedRoofr(t);
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=? AND cost_cents IS NULL', [f.catalog['Ridge vent']]);
  await t.must('catalog', { action: 'load-parts' });
  const made = await proposals.createProposal(t.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const ids = []; for (const n of ['Starter strip - rakes', 'Dumpster', 'Curb flashing', 'Atlas ProLam Hip & Ridge Shingles']) ids.push(Number((await q('SELECT id FROM field_catalog WHERE project_id=? AND name=?', [t.projectId, n]))[0].id));
  const p = await proposals.readProposal(t.scope, made.id);
  await t.must('proposal', { action: 'set-parts', id: made.id, revision: p.revision, option: 'good', pick: [...p.options[0].lines.map(l => l.catalog_id), ...ids] });
  const P = t.projectId;
  const pages = [`/field/proposal?project=${P}&id=${made.id}`, `/field/templates?project=${P}&template=${f.template_id}`, `/field/catalog?project=${P}`];
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const phone = await launchPhone({ width: 390, height: 844, mobile: false, scale: 1 });
  try {
    await phone.setCookies(base, { rh_session: t.session, rh_project: P });
    for (const url of pages) {
      const m = await phone.open(base + url);
      assert.equal(m.overflow, false, `${url}: page scrolls sideways (${m.sw}px) ${JSON.stringify(m.offenders)}`);
      if (url.includes('catalog')) continue;
      // open every group and look again: 190 rows must not push the page wide
      await phone.evaluate("document.querySelectorAll('#roof-parts details').forEach(d => { d.open = true; })");
      const open = await phone.evaluate(MEASURE(390));
      assert.equal(open.overflow, false, `${url} (groups open): page scrolls sideways (${open.sw}px) ${JSON.stringify(open.offenders)}`);
      const small = await phone.evaluate(`(() => [...document.querySelectorAll('#roof-parts input, #roof-parts select, #roof-parts summary, #roof-parts button, .rp-inline input, .rp-inline button')]
        .filter(el => el.checkVisibility && el.checkVisibility() && !el.hidden).map(el => { const r = el.getBoundingClientRect(); return { tag: el.tagName + (el.name ? '[' + el.name + ']' : ''), w: Math.round(r.width), h: Math.round(r.height) }; })
        .filter(x => x.w < 24 || x.h < 24).slice(0, 8))()`);
      assert.deepEqual(small, [], `${url}: controls under 24px`);
      const n = await phone.evaluate("document.querySelectorAll('#roof-parts input[name=pick]').length");
      assert.ok(n >= 190, `${url}: ${n} parts listed`);
    }
    // the search box narrows the list in the browser
    await phone.open(base + pages[0]);
    await phone.evaluate("(() => { const q = document.getElementById('rp-q'); q.value = 'valley'; q.dispatchEvent(new Event('input')); })()");
    const shown = await phone.evaluate("[...document.querySelectorAll('#roof-parts li.rp-row')].filter(li => !li.hidden).map(li => li.textContent.toLowerCase())");
    assert.ok(shown.length > 0 && shown.length < 15 && shown.every(s => s.includes('valley')), `search shows ${shown.length}`);
    await phone.evaluate("(() => { const q = document.getElementById('rp-q'); q.value = ''; const b = document.getElementById('rp-brand'); b.value = 'GAF'; b.dispatchEvent(new Event('change')); })()");
    const gaf = await phone.evaluate("[...document.querySelectorAll('#roof-parts li.rp-row')].filter(li => !li.hidden).map(li => li.getAttribute('data-brand'))");
    assert.ok(gaf.length >= 12 && gaf.every(b => b === 'GAF'), `brand filter shows ${gaf.length}`);
  } finally { await phone.close(); }
});
