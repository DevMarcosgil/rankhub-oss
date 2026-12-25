// test/field.plan.page.test.js - the plan takeoff tool page (tool field/plan in src/tools/field-plan.js) through the real app:
// open / status / scale / save / draft / reraster actions over POST ?format=json, the job-mismatch 403, the 409 detail, the page
// shell (#plan-data), the raster and thumb routes (404 until ready, then image/jpeg), the owner-only document rule and the roof
// writers guard. Uses the two-page fixture PDF.
import fs from 'node:fs';
import os from 'node:os';
import { parseCsv } from '../src/util/csv.js';
import path from 'node:path';
import { DEFAULT_CHROME, launchPhone } from '../scripts/lib/cdp-phone.mjs';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-plan-page-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const documents = await import('../src/field/documents.js');
const measure = await import('../src/field/measure.js');
const P = await import('../src/field/plan.js');
const { runPlanRaster } = await import('../src/jobs/plan-raster.js');
const { planDeps } = await import('../src/tools/field-plan.js');

const TWO = fs.readFileSync(new URL('./fixtures/plan/two-pages.pdf', import.meta.url));
let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email, access = 'team') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const scope = { workspaceId, projectId, userId, role: 'owner' };
  const job = await field.createJobTx(scope, { customer_name: 'Plan Page' });
  const up = await documents.uploadDocument(scope, { job_id: job.id, access, file: { upload: true, filename: 'plans.pdf', mimetype: 'application/pdf', buffer: TWO } });
  const document_id = up.ids[0];
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (extra = '') => `/field/plan?format=json&project=${projectId}${extra}`;
  const act = payload => b.post(url(), payload);
  const must = async payload => { const r = await act(payload); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  return { workspaceId, userId, projectId, scope, job, document_id, b, url, act, must };
}
const jobsOf = () => q("SELECT type, payload FROM jobs WHERE type='field/plan-raster'");
const mk = (type, vertices_pt, extra = {}) => ({ type, subject: 'Roof', vertices_pt, ...extra });

test('plan-open creates the measure and enqueues one raster job (deduped); plan-status lists the queued pages', async () => {
  const t = await tenant('pp1@example.com');
  const o = await t.must({ action: 'plan-open', job_id: t.job.id, document_id: t.document_id });
  assert.equal(o.ok, true); assert.equal(o.created, true); assert.equal(o.pages, 2); assert.ok(o.measure_id > 0);
  const jobs = await jobsOf();
  assert.equal(jobs.length, 1);
  const payload = typeof jobs[0].payload === 'string' ? JSON.parse(jobs[0].payload) : jobs[0].payload;
  assert.equal(payload.measure_id, o.measure_id); assert.equal(payload.key, `plan-raster:${o.measure_id}`);
  assert.equal(payload.workspace_id, t.workspaceId); assert.equal(payload.project_id, t.projectId);
  const again = await t.must({ action: 'plan-open', job_id: t.job.id, document_id: t.document_id });
  assert.equal(again.created, false); assert.equal(again.measure_id, o.measure_id);
  assert.equal((await jobsOf()).length, 1, 'a second open does not stack a second job');
  const st = await t.must({ action: 'plan-status', job_id: t.job.id, measure_id: o.measure_id });
  assert.equal(st.ok, true); assert.equal(st.measure_id, o.measure_id); assert.equal(st.revision, 1);
  assert.deepEqual(st.pages.map(p => p.status), ['queued', 'queued']);
  assert.deepEqual(st.pages.map(p => p.raster_url), [null, null]);
  const viaGet = await t.b.get(t.url(`&action=plan-status&job_id=${t.job.id}&measure_id=${o.measure_id}`));
  assert.equal(viaGet.statusCode, 200, viaGet.body);
  assert.equal(viaGet.json().pages.length, 2, 'plan-status is a declared read action on GET');
});

test('every action refuses a measure that belongs to another job (403) and an unknown action (400)', async () => {
  const t = await tenant('pp2@example.com');
  const o = await t.must({ action: 'plan-open', job_id: t.job.id, document_id: t.document_id });
  const other = await field.createJobTx(t.scope, { customer_name: 'Other Job' });
  for (const action of ['plan-status', 'plan-export', 'plan-scale', 'plan-save', 'plan-draft', 'plan-draft-read', 'plan-reraster']) {
    const r = await t.act({ action, job_id: other.id, measure_id: o.measure_id, page_id: 1, revision: 1, markups: [], payload: {}, method: 'ratio', ratio_text: '1/8"=1\'' });
    assert.equal(r.statusCode, 403, `${action}: ${r.body}`);
    assert.equal(r.json().state, 'error');
  }
  const none = await t.act({ action: 'plan-status', measure_id: o.measure_id });
  assert.equal(none.statusCode, 403, 'a missing job_id is a mismatch too');
  const bad = await t.act({ action: 'plan-nope', job_id: t.job.id, measure_id: o.measure_id });
  assert.equal(bad.statusCode, 400);
  assert.equal((await q('SELECT revision FROM field_measures WHERE id=?', [o.measure_id]))[0].revision, 1, 'nothing was written');
});

test('the page shell: GET /field/plan?measure= is HTML with #plan-data; without a measure it says how to open one', async () => {
  const t = await tenant('pp3@example.com');
  const o = await t.must({ action: 'plan-open', job_id: t.job.id, document_id: t.document_id });
  const html = await t.b.get(`/field/plan?project=${t.projectId}&measure=${o.measure_id}`);
  assert.equal(html.statusCode, 200, html.body.slice(0, 300));
  assert.match(html.body, /id="plan-data"/); assert.match(html.body, /id="plan-root"/);
  const m = /<script type="application\/json" id="plan-data">([\s\S]*?)<\/script>/.exec(html.body);
  const data = JSON.parse(m[1]);
  assert.equal(data.job_id, t.job.id); assert.equal(data.measure.id, o.measure_id); assert.equal(data.pages.length, 2);
  assert.ok(data.csrf && typeof data.csrf === 'string');
  const json = await t.b.get(`/field/plan?format=json&project=${t.projectId}&measure=${o.measure_id}`);
  assert.equal(json.statusCode, 200); assert.equal(json.json().extra.job_id, t.job.id);
  const empty = await t.b.get(`/field/plan?project=${t.projectId}`);
  assert.equal(empty.statusCode, 200); assert.match(empty.body, /Documents/);
  const missing = await t.b.get(`/field/plan?project=${t.projectId}&measure=999999`);
  assert.equal(missing.statusCode, 404);
});

test('raster and thumb routes: 404 until the job runs, then image/jpeg with the measure-image headers', async () => {
  const t = await tenant('pp4@example.com');
  const o = await t.must({ action: 'plan-open', job_id: t.job.id, document_id: t.document_id });
  const pages = await q('SELECT id FROM field_plan_pages WHERE measure_id=? ORDER BY page_no', [o.measure_id]);
  const p1 = pages[0].id;
  for (const kind of ['raster', 'thumb']) {
    const r = await t.b.get(`/field/plan/page/${p1}/${kind}.jpg?project=${t.projectId}`);
    assert.equal(r.statusCode, 404, kind); assert.deepEqual(r.json(), { error: 'not_found' });
  }
  const j = (await jobsOf())[0];
  const jp = { id: 1, type: 'field/plan-raster', payload: typeof j.payload === 'string' ? JSON.parse(j.payload) : j.payload };
  await runPlanRaster(jp, { budgetMs: 0 }); // a spent budget draws one sheet per run; the job requeues itself for the rest
  const mid = await t.must({ action: 'plan-status', job_id: t.job.id, measure_id: o.measure_id });
  assert.deepEqual(mid.pages.map(p => p.status), ['ready', 'queued']);
  for (const kind of ['raster', 'thumb']) {
    const r = await t.b.get(`/field/plan/page/${p1}/${kind}.jpg?project=${t.projectId}`);
    assert.equal(r.statusCode, 200, kind);
    assert.equal(r.headers['content-type'], 'image/jpeg');
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.equal(r.headers['cache-control'], 'private, max-age=3600');
    const bytes = r.rawPayload; assert.ok(bytes[0] === 0xff && bytes[1] === 0xd8, 'a JPEG');
  }
  await runPlanRaster(jp, { budgetMs: 0 });
  const st = await t.must({ action: 'plan-status', job_id: t.job.id, measure_id: o.measure_id });
  assert.deepEqual(st.pages.map(p => p.status), ['ready', 'ready']);
  assert.equal(st.pages[0].raster_url, `/field/plan/page/${p1}/raster.jpg`);
  // another workspace never sees the page
  const b2 = await tenant('pp4b@example.com');
  const cross = await b2.b.get(`/field/plan/page/${p1}/raster.jpg?project=${b2.projectId}`);
  assert.equal(cross.statusCode, 404);
  const anon = await app.inject({ method: 'GET', url: `/field/plan/page/${p1}/raster.jpg` });
  assert.ok([302, 401].includes(anon.statusCode), `anonymous is refused (${anon.statusCode})`);
});

test('pageFile applies the document rule: an owner-only plan is a 404 for a non-owner role', async () => {
  const t = await tenant('pp5@example.com', 'owner');
  const o = await P.openPlan(t.scope, { job_id: t.job.id, document_id: t.document_id });
  const page = await one('SELECT id FROM field_plan_pages WHERE measure_id=? ORDER BY page_no LIMIT 1', [o.measure_id]);
  await runPlanRaster({ id: 1, type: 'field/plan-raster', payload: { measure_id: o.measure_id, workspace_id: t.workspaceId, project_id: t.projectId, key: `plan-raster:${o.measure_id}` } });
  const file = await P.pageFile(t.scope, { page_id: page.id, kind: 'raster' });
  assert.equal(file.mime, 'image/jpeg'); assert.ok(fs.existsSync(file.abs));
  assert.equal((await P.pageFile(t.scope, { page_id: page.id, kind: 'thumb' })).mime, 'image/jpeg');
  assert.equal(await P.pageFile({ ...t.scope, role: 'crew' }, { page_id: page.id, kind: 'raster' }), null);
  await assert.rejects(P.exportPlanMarkups({ ...t.scope, role: 'crew' }, { measure_id: o.measure_id, file_type: 'csv' }), e => e.statusCode === 404);
  assert.equal(await P.pageFile(t.scope, { page_id: 999999, kind: 'raster' }), null);
  assert.equal(await P.pageFile(t.scope, { page_id: page.id, kind: 'bogus' }), null);
});

test('plan-scale, plan-save, a stale save (409 with the server revision), plan-draft and plan-draft-read', async () => {
  const t = await tenant('pp6@example.com');
  const o = await t.must({ action: 'plan-open', job_id: t.job.id, document_id: t.document_id });
  const base = { job_id: t.job.id, measure_id: o.measure_id };
  const page = await one('SELECT id FROM field_plan_pages WHERE measure_id=? ORDER BY page_no LIMIT 1', [o.measure_id]);
  const noRev = await t.act({ ...base, action: 'plan-scale', page_id: page.id, method: 'ratio', ratio_text: '1 in = 10 ft' });
  assert.equal(noRev.statusCode, 400, 'plan-scale without a revision is refused');
  const sc = await t.must({ ...base, action: 'plan-scale', page_id: page.id, revision: 1, method: 'points', p1_pt: [0, 0], p2_pt: [72, 0], ref_len: 10, ref_unit: 'ft' });
  assert.equal(sc.ok, true); assert.equal(sc.revision, 2); assert.equal(sc.page.scale.method, 'points');
  const staleScale = await t.act({ ...base, action: 'plan-scale', page_id: page.id, revision: 1, method: 'ratio', ratio_text: '1 in = 10 ft' });
  assert.equal(staleScale.statusCode, 409, staleScale.body);
  assert.deepEqual(staleScale.json().detail, { server: { revision: 2 } }, 'a stale plan-scale is a 409 with the server revision');
  const s1 = await t.must({ ...base, action: 'plan-save', page_id: page.id, revision: 2, markups: [mk('length', [[0, 0], [72, 0]])] });
  assert.equal(s1.ok, true); assert.equal(s1.revision, 3); assert.equal(s1.markups.length, 1);
  assert.ok(Math.abs(s1.markups[0].value_ft - 10) < 1e-6);
  const s2 = await t.must({ ...base, action: 'plan-save', page_id: page.id, revision: 3, markups: JSON.stringify([{ ...s1.markups[0] }, mk('count', [[10, 10]])]) });
  assert.equal(s2.revision, 4); assert.equal(s2.markups.length, 2, 'markups may arrive as a JSON string');
  const stale = await t.act({ ...base, action: 'plan-save', page_id: page.id, revision: 2, markups: [] });
  assert.equal(stale.statusCode, 409, stale.body);
  const sj = stale.json();
  assert.equal(sj.state, 'error'); assert.equal(sj.statusCode, 409); assert.deepEqual(sj.detail, { server: { revision: 4 } });
  assert.ok(sj.message);
  assert.equal((await q('SELECT revision FROM field_measures WHERE id=?', [o.measure_id]))[0].revision, 4, 'the stale save left the first one standing');
  const none = await t.must({ ...base, action: 'plan-draft-read' });
  assert.equal(none.ok, true); assert.equal(none.draft, null);
  const d = await t.must({ ...base, action: 'plan-draft', base_revision: 4, payload: { page_id: page.id, markups: [{ type: 'count' }] } });
  assert.equal(d.ok, true); assert.equal(d.base_revision, 4); assert.equal(d.stale, false);
  const d2 = await t.must({ ...base, action: 'plan-draft', base_revision: 4, payload: JSON.stringify({ x: 1 }) });
  assert.equal(d2.ok, true, 'payload may arrive as a JSON string');
  const r = await t.must({ ...base, action: 'plan-draft-read' });
  assert.equal(r.draft.base_revision, 4); assert.deepEqual(r.draft.payload, { x: 1 });
  const viaGet = await t.b.get(t.url(`&action=plan-draft-read&job_id=${t.job.id}&measure_id=${o.measure_id}`));
  assert.equal(viaGet.statusCode, 200); assert.deepEqual(viaGet.json().draft.payload, { x: 1 });
});

test('plan-reraster requeues failed pages and enqueues the job again; nothing failed means no job', async () => {
  const t = await tenant('pp7@example.com');
  const o = await t.must({ action: 'plan-open', job_id: t.job.id, document_id: t.document_id });
  const base = { job_id: t.job.id, measure_id: o.measure_id };
  const calls = [];
  const real = planDeps.enqueue;
  planDeps.enqueue = async (...a) => { calls.push(a); return real(...a); };
  try {
    const none = await t.must({ ...base, action: 'plan-reraster' });
    assert.equal(none.requeued, 0); assert.equal(calls.length, 0);
    await q("UPDATE field_plan_pages SET status='failed', error='boom' WHERE measure_id=? AND page_no=2", [o.measure_id]);
    const r = await t.must({ ...base, action: 'plan-reraster' });
    assert.equal(r.requeued, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'field/plan-raster');
    assert.equal(calls[0][1].key, `plan-raster:${o.measure_id}`);
    assert.deepEqual(calls[0][2], { workspaceId: t.workspaceId, dedupe: true });
    const st = await t.must({ ...base, action: 'plan-status' });
    assert.deepEqual(st.pages.map(p => p.status), ['queued', 'queued']);
  } finally { planDeps.enqueue = real; }
});

test('the roof writers refuse a plan measure (400); a plan measure is not saved as a roof', async () => {
  const t = await tenant('pp9@example.com');
  const o = await P.openPlan(t.scope, { job_id: t.job.id, document_id: t.document_id });
  const id = o.measure_id;
  const expectGuard = async (fn) => assert.rejects(fn, e => e.statusCode === 400 && /plan takeoff; open it from the plan page/.test(e.message));
  await expectGuard(() => measure.saveMeasure(t.scope, { id, revision: 1, facets: [], edges: [] }));
  await expectGuard(() => measure.saveDraft(t.scope, { id, base_revision: 1, facets: [], edges: [] }));
  await expectGuard(() => measure.setManualTotals(t.scope, { id, revision: 1, totals: {} }));
  await expectGuard(() => measure.finalizeMeasure(t.scope, { id, revision: 1 }));
});

test('plan-data is script-safe: a markup label that closes the script tag stays escaped in the page', async () => {
  const t = await tenant('pp10@example.com');
  const o = await t.must({ action: 'plan-open', job_id: t.job.id, document_id: t.document_id });
  const page = await one('SELECT id FROM field_plan_pages WHERE measure_id=? ORDER BY page_no LIMIT 1', [o.measure_id]);
  const evil = '</script><img src=x onerror=1>';
  await t.must({ action: 'plan-save', job_id: t.job.id, measure_id: o.measure_id, page_id: page.id, revision: 1, markups: [mk('count', [[5, 5]], { label: evil })] });
  const html = (await t.b.get(`/field/plan?project=${t.projectId}&measure=${o.measure_id}`)).body;
  assert.ok(!html.includes('</script><img'), 'the raw closing tag must not appear');
  assert.ok(html.includes('\\u003c/script\\u003e\\u003cimg src=x onerror=1\\u003e'), 'the escaped form is there');
  const data = JSON.parse(/<script type="application\/json" id="plan-data">([\s\S]*?)<\/script>/.exec(html)[1]);
  assert.equal(data.markups[0].label, evil, 'and it parses back to the original text');
});


test('plan editor applies a scale to two sheets and shows the saved total after reload', { skip: !fs.existsSync(DEFAULT_CHROME), timeout: 90000 }, async () => {
  const t = await tenant('scale-ui@example.com');
  const { measure_id } = await t.must({ action: 'plan-open', job_id: t.job.id, document_id: t.document_id });
  await runPlanRaster({ id: 1, type: 'field/plan-raster', payload: { measure_id, workspace_id: t.workspaceId, project_id: t.projectId } });
  const { pages } = await P.planStatus(t.scope, { measure_id });
  assert.equal(pages[0].status, 'ready');
  let revision = 1;
  for (const page of pages) {
    const saved = await P.savePageMarkups(t.scope, { measure_id, page_id: page.id, revision, markups: [mk('length', [[0, 0], [72, 0]], { label: '=Roof & <trim>' })] });
    revision = saved.revision;
  }
  const base = await app.listen({ port: 0, host: '127.0.0.1' });
  const { config } = await import('../src/config.js');
  const originalUrl = config.appUrl;
  const phone = await launchPhone({ width: 390, height: 844, mobile: true, scale: 1 });
  try {
    config.appUrl = base;
    await phone.setCookies(base, { rh_session: session(t.userId, t.workspaceId), rh_project: t.projectId });
    const url = `${base}/field/plan?project=${t.projectId}&measure=${measure_id}`;
    await phone.open(url);
    const clicked = await phone.evaluate(`(() => {
      document.querySelector('#plan-scale-btn').click();
      document.querySelector('#plan-scale-range').value = '1-2';
      document.querySelector('#plan-scale-ratio').value = '1 in = 20 ft';
      document.querySelector('#plan-scale-ratio-apply').click();
      return true;
    })()`);
    assert.equal(clicked, true);
    const message = await phone.evaluate(`new Promise(resolve => {
      const node = document.querySelector('#plan-msg');
      function done() {
        if (!node.textContent.includes('on 2 sheets')) return;
        observer.disconnect(); clearTimeout(timer); resolve(node.textContent);
      }
      const observer = new MutationObserver(done);
      const timer = setTimeout(() => { observer.disconnect(); resolve(node.textContent); }, 5000);
      observer.observe(node, { childList: true, subtree: true }); done();
    })`);
    assert.match(message, /on 2 sheets/);
    await phone.open(url);
    const savedPlan = await t.b.get(t.url(`&measure=${measure_id}`));
    assert.equal(savedPlan.statusCode, 200);
    assert.deepEqual(savedPlan.json().extra.measure.totals.plan.by_subject,
      [{ subject: 'Roof', length_ft: 40, area_sqft: 0, count: 0 }]);
    const scales = await phone.evaluate("JSON.parse(document.querySelector('#plan-data').textContent).pages.map(p => p.scale.ft_per_pt)");
    assert.deepEqual(scales, [20 / 72, 20 / 72]);
    assert.match(await phone.evaluate("document.querySelector('#plan-totals-body').textContent"), /40/);
    const choose = (id, value) => phone.evaluate(`(() => {
      const select = document.getElementById('${id}'); select.value = '${value}'; select.dispatchEvent(new Event('change'));
      return document.querySelector('#plan-totals-body').textContent;
    })()`);
    await choose('plan-totals-unit', 'metric');
    const docTotals = await choose('plan-totals-scope', 'document');
    assert.match(docTotals, /12.192 m/);
    assert.doesNotMatch(docTotals, /This sheet/);
    const currentSheet = await choose('plan-totals-scope', 'sheet');
    assert.match(currentSheet, /6.096 m/);
    assert.doesNotMatch(currentSheet, /Whole plan/);
    // Capture the downloaded files at the browser's object-URL boundary.
    for (const format of ['csv', 'xml']) {
      const file = await phone.evaluate(`new Promise((resolve, reject) => {
        const original = HTMLAnchorElement.prototype.click;
        const timeout = setTimeout(() => reject(new Error('Export timed out')), 5000);
        HTMLAnchorElement.prototype.click = async function () {
          HTMLAnchorElement.prototype.click = original;
          try {
            const text = await (await fetch(this.href)).text();
            const doc = new DOMParser().parseFromString(text, 'application/xml');
            resolve({ name: this.download, text, labels: [...doc.querySelectorAll('markup > label')].map(n => n.textContent) });
          } catch (error) { reject(error); } finally { clearTimeout(timeout); }
        };
        document.getElementById('plan-export-${format}').click();
      })`);
      assert.equal(file.name, `plan-${measure_id}-markups.${format}`);
      if (format === 'xml') assert.deepEqual(file.labels, ['=Roof & <trim>', '=Roof & <trim>']);
      else {
        const [columns, ...rows] = parseCsv(file.text);
        assert.deepEqual(rows.map(r => r[columns.indexOf('page_no')]), ['1', '2']);
        for (const row of rows) {
          assert.equal(row[columns.indexOf('label')], "'=Roof & <trim>");
          assert.equal(row[columns.indexOf('value_ft')], '20');
          assert.ok(row[columns.indexOf('created_at')]);
          assert.deepEqual(JSON.parse(row[columns.indexOf('vertices_pt')]), [[0, 0], [72, 0]]);
        }
      }
    }
    await choose('plan-totals-scope', 'both');
    await choose('plan-totals-unit', 'plan');
    await phone.evaluate(`(() => {
      document.querySelector('#plan-list button').click();
      const unit = document.querySelector('#plan-length-unit');
      unit.value = 'm'; unit.dispatchEvent(new Event('change'));
      document.querySelector('#plan-caption-label').click();
      document.querySelector('#plan-save').click();
    })()`);
    const saved = await phone.evaluate(`new Promise(resolve => {
      const timer = setInterval(() => {
        if (document.querySelector('#plan-msg').textContent === 'Saved.') { clearInterval(timer); resolve(true); }
      }, 50);
      setTimeout(() => { clearInterval(timer); resolve(false); }, 5000);
    })`);
    assert.equal(saved, true);
    await phone.open(url);
    assert.match(await phone.evaluate("document.querySelector('#plan-list').textContent"), /6\.1 m/);
    await phone.evaluate("document.querySelector('#plan-list button').click()");
    assert.equal(await phone.evaluate("document.querySelector('#plan-caption-label').checked"), true);
    assert.equal(await phone.evaluate("document.querySelector('#plan-length-unit').value"), 'm');
    for (const tool of ['polylength', 'perimeter']) {
      await phone.evaluate(`document.querySelector('[data-tool="${tool}"]').click()`);
      const box = await phone.evaluate(`(() => {
        const canvas = document.querySelector('.plan-canvas');
        canvas.scrollIntoView({ block: 'center' });
        const { x, y, width, height } = canvas.getBoundingClientRect();
        return { x, y, width, height };
      })()`);
      for (const [fx, fy] of [[.25, .45], [.55, .45], [.55, .6]]) {
        for (const type of ['mousePressed', 'mouseReleased']) {
          await phone.send('Input.dispatchMouseEvent', { type, x: box.x + fx * box.width, y: box.y + fy * box.height, button: 'left', clickCount: 1 });
        }
      }
      if (tool === 'polylength') await phone.evaluate(`(() => {
        const rise = document.querySelector('#plan-rise'); rise.value = '2'; rise.dispatchEvent(new Event('change'));
      })()`);
      await phone.evaluate("document.querySelector('#plan-finish').click()");
    }
    await phone.evaluate("document.querySelector('#plan-save').click()");
    const deadline = Date.now() + 5000;
    let paths = [];
    while (Date.now() < deadline && paths.length !== 2) {
      await new Promise(resolve => setTimeout(resolve, 100));
      const current = await P.listPlanMarkups(t.scope, { measure_id, page_id: pages[0].id });
      paths = current.markups.filter(m => m.appearance?.attrs?.path_kind);
    }
    assert.equal(paths.length, 2);
    const [poly, perimeter] = paths;
    assert.equal(poly.appearance.attrs.rise_drop_ft, 2);
    assert.equal(perimeter.appearance.attrs.path_kind, 'perimeter');
    assert.equal(perimeter.value_sqft, null);
    assert.ok(perimeter.value_ft > poly.value_ft);
    const current = await P.listPlanMarkups(t.scope, { measure_id, page_id: pages[0].id });
    const rect = (lo,hi) => [[lo,lo],[hi,lo],[hi,hi],[lo,hi]];
    await P.savePageMarkups(t.scope, { measure_id, page_id: pages[0].id, revision: current.revision, markups: [
      ...current.markups, mk('area', rect(0,72), { label: 'Outer' }), mk('area', rect(18,36), { label: 'Opening' }),
    ] });
    await phone.open(url);
    assert.equal(await phone.evaluate(`(() => {
      [...document.querySelectorAll('#plan-list button')].find(b => b.textContent.includes('Outer')).click();
      document.querySelector('#plan-subtract').click();
      document.querySelector('#plan-save').click();
      return true;
    })()`), true);
    let net;
    for (let i = 0; i < 50; i++) {
      const stored = await P.listPlanMarkups(t.scope, { measure_id, page_id: pages[0].id });
      net = stored.markups.find(m => m.label === 'Outer');
      if (net.appearance?.attrs?.cutouts?.length && !stored.markups.some(m => m.label === 'Opening')) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(net.value_sqft, 375);
    assert.deepEqual(net.appearance.attrs.cutouts, [rect(18,36)]);
    await phone.open(url);
    assert.match(await phone.evaluate("document.querySelector('#plan-list').textContent"), /375 sq ft/);
    await phone.evaluate(`(() => {
      [...document.querySelectorAll('#plan-list button')].find(b => b.textContent.includes('Outer')).click();
      const unit = document.querySelector('#plan-depth-unit'), depth = document.querySelector('#plan-depth');
      unit.value = 'in'; unit.dispatchEvent(new Event('change'));
      depth.value = '6'; depth.dispatchEvent(new Event('change'));
      document.querySelector('#plan-save').click();
    })()`);
    for (let i = 0; i < 50; i++) {
      const stored = await P.listPlanMarkups(t.scope, { measure_id, page_id: pages[0].id });
      net = stored.markups.find(m => m.label === 'Outer');
      if (net.volume_cuft === 187.5) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(net.volume_cuft, 187.5);
    await phone.open(url);
    assert.match(await phone.evaluate("document.querySelector('#plan-list').textContent"), /375 sq ft · 187.5 cu ft/);
    assert.match(await phone.evaluate("document.querySelector('#plan-totals-body').textContent"), /187.5 cu ft/);
    await phone.evaluate(`(() => {
      [...document.querySelectorAll('#plan-list button')].find(b => b.textContent.includes('Outer')).click();
      const slope = document.querySelector('#plan-slope'), unit = document.querySelector('#plan-slope-unit');
      slope.value = '9'; slope.dispatchEvent(new Event('change'));
      unit.value = 'grade'; unit.dispatchEvent(new Event('change'));
      document.querySelector('#plan-save').click();
    })()`);
    for (let i = 0; i < 50; i++) {
      const stored = await P.listPlanMarkups(t.scope, { measure_id, page_id: pages[0].id });
      net = stored.markups.find(m => m.label === 'Outer');
      if (net.value_sqft === 468.75) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(net.value_sqft, 468.75);
    assert.equal(net.appearance.attrs.slope.unit, 'grade');
    await phone.open(url);
    await phone.evaluate("[...document.querySelectorAll('#plan-list button')].find(b => b.textContent.includes('Outer')).click()");
    assert.equal(await phone.evaluate("document.querySelector('#plan-slope').valueAsNumber"), 75);
    assert.match(await phone.evaluate("document.querySelector('#plan-list').textContent"), /234.375 cu ft/);
    await phone.evaluate(`(() => {
      for (const field of ['value','label','depth','width']) document.querySelector('#plan-caption-' + field).click();
      document.querySelector('#plan-save').click();
    })()`);
    for (let i = 0; i < 50; i++) {
      const stored = await P.listPlanMarkups(t.scope, { measure_id, page_id: pages[0].id });
      net = stored.markups.find(m => m.label === 'Outer');
      if (net.appearance?.attrs?.caption_width) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(net.appearance.attrs.caption_value, false);
    assert.equal(net.appearance.attrs.caption_volume, true);
    assert.equal(net.value_sqft, 468.75);
    await phone.open(url);
    const captions = await phone.evaluate(`(async () => {
      const seen = [], proto = CanvasRenderingContext2D.prototype, original = proto.fillText;
      proto.fillText = function(text, ...args) { seen.push(text); return original.call(this, text, ...args); };
      try {
        [...document.querySelectorAll('#plan-list button')].find(b => b.textContent.includes('Outer')).click();
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      } finally { proto.fillText = original; }
      return seen;
    })()`);
    assert.ok(captions.some(text => /^Outer · 234\.375 cu ft · 6 in depth · 20ft wide$/.test(text)), JSON.stringify(captions));

    await phone.evaluate("document.querySelector('[data-tool=count]').click()");
    const box = await phone.evaluate(`(() => {
      const c = document.querySelector('.plan-canvas');
      c.scrollIntoView({ block: 'center' });
      const { x, y, width, height } = c.getBoundingClientRect(); return { x, y, width, height };
    })()`);
    for (const f of [.38,.65]) {
      for (const type of ['mousePressed','mouseReleased']) await phone.send('Input.dispatchMouseEvent', {
        type, x: box.x + box.width * f, y: box.y + box.height * .5, button: 'left', clickCount: 1,
      });
    }
    const distinct = await phone.evaluate(`(async () => {
      const select = document.querySelector('#plan-count-style'), canvas = document.querySelector('.plan-canvas');
      const images = new Set();
      for (const option of select.options) {
        select.value = option.value; select.dispatchEvent(new Event('change'));
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        images.add(canvas.toDataURL());
      }
      document.querySelector('#plan-finish').click(); document.querySelector('#plan-save').click();
      return images.size;
    })()`);
    assert.equal(distinct, 5);
    let group;
    for (let i = 0; i < 50; i++) {
      const stored = await P.listPlanMarkups(t.scope, { measure_id, page_id: pages[0].id });
      group = stored.markups.find(m => m.type === 'count');
      if (group) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(group?.count_n, 2);
    assert.equal(group.appearance.attrs.count_style, 'triangle');
    await phone.open(url);
    await phone.evaluate("[...document.querySelectorAll('#plan-list button')].at(-1).click()");
    assert.equal(await phone.evaluate("document.querySelector('#plan-count-style').value"), 'triangle');
  } finally {
    config.appUrl = originalUrl;
    await phone.close();
  }
});

test('phone draws diameter, radius, sector and angle with the toolbar and reopens them', { skip: !fs.existsSync(DEFAULT_CHROME), timeout: 90000 }, async () => {
  const t = await tenant('dimension-ui@example.com');
  const { measure_id } = await t.must({ action: 'plan-open', job_id: t.job.id, document_id: t.document_id });
  await runPlanRaster({ id: 1, type: 'field/plan-raster', payload: { measure_id, workspace_id: t.workspaceId, project_id: t.projectId } });
  const { pages, revision } = await P.planStatus(t.scope, { measure_id });
  await P.setPageScale(t.scope, { measure_id, page_id: pages[0].id, revision, method: 'ratio', ratio_text: '1 in = 72 ft' });
  const base = app.server.listening ? `http://127.0.0.1:${app.server.address().port}` : await app.listen({ port: 0, host: '127.0.0.1' });
  const { config } = await import('../src/config.js'), originalUrl = config.appUrl;
  const phone = await launchPhone({ width: 390, height: 844, mobile: true, scale: 1 });
  try {
    config.appUrl = base;
    await phone.setCookies(base, { rh_session: session(t.userId, t.workspaceId), rh_project: t.projectId });
    const url = `${base}/field/plan?project=${t.projectId}&measure=${measure_id}`;
    await phone.open(url);
    await phone.evaluate("document.querySelector('#plan-ortho').click()");
    for (const tool of ['diameter','radius','sector','angle']) {
      await phone.evaluate(`document.querySelector('[data-tool="${tool}"]').click()`);
      const points = [[.3,.45],[.6,.45]];
      if (tool === 'angle' || tool === 'sector') points.push([.6,.6]);
      for (const [x,y] of points) {
        const box = await phone.evaluate(`(() => {
          const canvas = document.querySelector('.plan-canvas'); canvas.scrollIntoView({ block: 'center' });
          const { x, y, width, height } = canvas.getBoundingClientRect(); return { x, y, width, height };
        })()`);
        for (const type of ['mousePressed','mouseReleased']) await phone.send('Input.dispatchMouseEvent', {
          type, x: box.x + box.width*x, y: box.y + box.height*y, button: 'left', clickCount: 1,
        });
      }
    }
    await phone.evaluate("document.querySelector('#plan-save').click()");
    let marks = [];
    for (let i = 0; i < 50; i++) {
      marks = (await P.listPlanMarkups(t.scope, { measure_id })).markups;
      if (marks.length === 4) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.deepEqual(marks.map(m => m.appearance?.attrs?.path_kind), ['diameter','radius','sector','angle']);
    assert.ok(marks[0].value_ft > 0);
    for (const radial of marks.slice(0, 3)) {
      const [a,b] = radial.vertices_pt;
      assert.ok(Math.abs(radial.value_ft - Math.hypot(b[0]-a[0], b[1]-a[1])) <= .001);
    }
    assert.ok(Math.abs(marks[3].value_degrees - 90) < .05);
    await phone.open(url);
    assert.match(await phone.evaluate("document.querySelector('#plan-list').textContent"), /Angle90°/);
    const current = await P.listPlanMarkups(t.scope, { measure_id });
    const all = marks.flatMap(m => m.vertices_pt);
    const xs = all.map(p => p[0]), ys = all.map(p => p[1]);
    const l = Math.min(...xs)-10, r = Math.max(...xs)+10, b = Math.min(...ys)-10, h = Math.max(...ys)+10;
    await P.savePageMarkups(t.scope, { measure_id, page_id: pages[0].id, revision: current.revision,
      markups: [...current.markups, mk('area', [[l,b],[r,b],[r,h],[l,h]], { label: 'Boundary' })] });
    await phone.open(url);
    await phone.evaluate(`(() => {
      [...document.querySelectorAll('#plan-list button')].find(b => b.textContent.includes('Boundary')).click();
      document.querySelector('#plan-space-name').value = 'Shop floor';
      document.querySelector('#plan-space-apply').click();
      document.querySelector('#plan-save').click();
    })()`);
    let group;
    for (let i = 0; i < 50; i++) {
      group = (await measure.readMeasure(t.scope, measure_id)).totals.plan.by_space?.[0];
      if (group?.name === 'Shop floor') break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(group?.name, 'Shop floor');
    assert.ok(group.length_ft > 0);
    assert.equal(group.area_sqft, 0);
    await phone.open(url);
    assert.match(await phone.evaluate("document.querySelector('#plan-totals-body').textContent"), /Space · Shop floor/);
    await phone.evaluate(`(() => {
      [...document.querySelectorAll('#plan-list button')].find(b => b.textContent.includes('Boundary')).click();
      document.querySelector('#plan-layer-name').value = 'Rooms';
      document.querySelector('#plan-layer-apply').click();
      document.querySelector('#plan-save').click();
    })()`);
    let boundary;
    for (let i = 0; i < 50; i++) {
      boundary = (await P.listPlanMarkups(t.scope, { measure_id })).markups.find(m => m.label === 'Boundary');
      if (boundary.appearance.attrs.layer_name === 'Rooms') break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(boundary.appearance.attrs.layer_name, 'Rooms');
    await phone.open(url);
    await phone.evaluate("document.querySelector('[data-layer=Rooms]').click()");
    assert.doesNotMatch(await phone.evaluate("document.querySelector('#plan-list').textContent"), /Boundary/);
    await phone.open(url);
    assert.equal(await phone.evaluate("document.querySelector('[data-layer=Rooms]').checked"), false);
    const layerPaint = () => phone.evaluate(`(async () => {
      const proto = CanvasRenderingContext2D.prototype, original = proto.fillText, text = [];
      proto.fillText = function(value, ...args) { text.push(value); return original.call(this, value, ...args); };
      try {
        document.querySelector('#plan-fit').click();
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      } finally { proto.fillText = original; }
      return text.includes('Shop floor');
    })()`);
    assert.equal(await layerPaint(), false);
    assert.match(await phone.evaluate("document.querySelector('#plan-totals-body').textContent"), /Space · Shop floor/);
    await phone.evaluate("document.querySelector('[data-layer=Rooms]').click()");
    assert.match(await phone.evaluate("document.querySelector('#plan-list').textContent"), /Boundary/);
    assert.equal(await layerPaint(), true);
    const place = async (tool, fx, fy) => {
      await phone.evaluate(`document.querySelector('[data-tool="${tool}"]').click()`);
      const point = await phone.evaluate(`(() => {
        const c = document.querySelector('.plan-canvas'); c.scrollIntoView({ block: 'center' });
        const rect = c.getBoundingClientRect(); return { x: rect.x+rect.width*${fx}, y: rect.y+rect.height*${fy} };
      })()`);
      for (const type of ['mousePressed','mouseReleased']) await phone.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
    };
    await place('legend', .18, .4);
    const painted = () => phone.evaluate(`(async () => {
      const proto = CanvasRenderingContext2D.prototype, original = proto.fillText, text = [];
      proto.fillText = function(value, ...args) { text.push(value); return original.call(this, value, ...args); };
      try {
        document.querySelector('#plan-fit').click();
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      } finally { proto.fillText = original; }
      return text.slice(text.lastIndexOf('Sheet legend') + 1);
    })()`);
    assert.ok((await painted()).includes('Subject'));
    await place('count', .32, .62);
    await phone.evaluate(`(() => {
      const subject = document.querySelector('#plan-subject'); subject.value = 'Pumps'; subject.dispatchEvent(new Event('input'));
      document.querySelector('#plan-finish').click();
    })()`);
    assert.ok((await painted()).includes('Pumps'));
    await phone.evaluate("document.querySelector('#plan-save').click()");
    let legend;
    for (let i = 0; i < 50; i++) {
      legend = (await P.listPlanMarkups(t.scope, { measure_id })).markups.find(m => m.appearance?.attrs?.legend);
      if (legend) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(legend?.count_n, null);
    assert.equal((await measure.readMeasure(t.scope, measure_id)).totals.plan.count, 1);
    await phone.open(url);
    assert.ok((await painted()).includes('Pumps'));
    await phone.evaluate(`(() => {
      [...document.querySelectorAll('#plan-list button')].find(b => b.textContent.includes('Pumps')).click();
      const style = document.querySelector('#plan-count-style'); style.value = 'diamond'; style.dispatchEvent(new Event('change'));
      document.querySelector('#plan-preset-name').value = 'Pump symbol';
      document.querySelector('#plan-preset-save').click();
    })()`);
    await phone.open(url);
    assert.equal(await phone.evaluate("document.querySelector('#plan-preset-list').value"), 'Pump symbol');
    await phone.evaluate("document.querySelector('#plan-preset-use').click()");
    const anchor = await phone.evaluate(`(() => {
      const c = document.querySelector('.plan-canvas'); c.scrollIntoView({ block: 'center' });
      const r = c.getBoundingClientRect(); return {x:r.x+r.width*.64,y:r.y+r.height*.55};
    })()`);
    for (const type of ['mousePressed','mouseReleased']) await phone.send('Input.dispatchMouseEvent', { type, ...anchor, button: 'left', clickCount: 1 });
    await phone.evaluate("document.querySelector('#plan-finish').click(); document.querySelector('#plan-save').click()");
    let pumps;
    for (let i = 0; i < 50; i++) {
      pumps = (await P.listPlanMarkups(t.scope, { measure_id })).markups.filter(m => m.subject === 'Pumps');
      if (pumps.length === 2) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(pumps.length, 2);
    assert.equal(pumps[1].appearance.attrs.count_style, 'diamond');
    assert.notDeepEqual(pumps[1].vertices_pt, pumps[0].vertices_pt);
  } finally {
    config.appUrl = originalUrl;
    await phone.close();
  }
});
