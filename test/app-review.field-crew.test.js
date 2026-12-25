import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';
import { DEFAULT_CHROME, launchPhone, MEASURE } from '../scripts/lib/cdp-phone.mjs';
import { buildApp } from '../src/app.js';
import { createWorkspaceWithOwner, hashPassword, signSession } from '../src/auth.js';
import { config } from '../src/config.js';
import { closePool, q } from '../src/db.js';
import { setWorkspaceApps } from '../src/entitlements.js';
import * as team from '../src/field/team.js';

let app;
let H;
let base;
const originalAppUrl = config.appUrl;
const originalAppLibrary = config.ui.appLibrary;

const originalRos = config.rosFullSuite.enabled;
before(async () => {
  config.rosFullSuite.enabled = true;
  assert.ok(await dbAvailable(), 'test database must be available');
  config.ui.appLibrary = true;
  app = await buildApp({ logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = config.appUrl = 'http://127.0.0.1:' + app.server.address().port;
  H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team });
});
beforeEach(resetTables);
after(async () => {
  config.rosFullSuite.enabled = originalRos;
  config.ui.appLibrary = originalAppLibrary;
  config.appUrl = originalAppUrl;
  await app?.close();
  await closePool();
});

async function crewDay() {
  const tenant = await H.tenant('dispatch@example.test');
  await setWorkspaceApps(tenant.workspaceId, ['field'], { source: 'owner' });
  await team.seedDefaultRoles(tenant.scope);
  const crewRole = (await team.listRoles(tenant.scope)).find(role => role.name === 'Crew');
  const crew = await H.login(tenant, 'crew@example.test', 'Pat Crew');
  await team.setUserRole(tenant.scope, { user_id: crew.userId, role_id: crewRole.id });

  const job = await tenant.must('board', { action: 'create', customer_name: 'Elm Street repair' });
  const other = await tenant.must('board', { action: 'create', customer_name: 'Maple Street repair' });
  await team.assign(tenant.scope, { job_id: job.id, user_id: crew.userId });
  const classic = await crew.b.post('/library/view', { view: 'classic', next: '/field/board' });
  assert.ok([302, 303].includes(classic.statusCode), classic.body);
  return { tenant, crew, job, other };
}

async function press(phone, selector, mobile) {
  const point = await phone.evaluate('(async () => {' +
    'const el = Array.from(document.querySelectorAll(' + JSON.stringify(selector) + ')).find(el => el.tabIndex >= 0 && el.checkVisibility({ visibilityProperty: true }));' +
    'if (!el) return null;' +
    'el.scrollIntoView({ block: "center", inline: "center" });' +
    'await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));' +
    'const r = el.getBoundingClientRect(); const x = r.x + r.width / 2; const y = r.y + r.height / 2;' +
    'const hit = document.elementFromPoint(x, y); return { x, y, blocked: el.contains(hit) ? null : hit?.outerHTML.slice(0, 160) || "outside the viewport" };' +
  '})()');
  assert.ok(point, 'visible control: ' + selector);
  const { blocked, ...coordinates } = point;
  assert.equal(blocked, null, 'click target for ' + selector);
  if (mobile) {
    await phone.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [coordinates] });
    await phone.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } else {
    await phone.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...coordinates });
    await phone.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...coordinates, button: 'left', buttons: 1, clickCount: 1 });
    await phone.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...coordinates, button: 'left', clickCount: 1 });
  }
}

async function activate(phone, selector, mobile) {
  const loaded = phone.waitForEvent('Page.loadEventFired', 10000);
  await press(phone, selector, mobile);
  if (!await loaded) assert.fail('navigation from ' + selector + ' stopped at ' + await phone.evaluate('location.pathname + location.search'));
}

async function pageText(phone, selector) {
  return phone.evaluate('document.querySelector(' + JSON.stringify(selector) + ')?.textContent?.trim() || ""');
}

for (const [width, height, mobile] of [[390, 844, true], [1440, 900, false]]) {
  test('Classic crew completes and reopens a job form at ' + width + ' px',
    { skip: !existsSync(DEFAULT_CHROME), timeout: 75000 }, async (t) => {
      const { tenant, crew, job, other } = await crewDay();
      const phone = await launchPhone({ width, height, mobile, scale: 1 });
      t.after(() => phone.close());
      if (!mobile) await phone.send('Emulation.setTouchEmulationEnabled', { enabled: false });
      await phone.setCookies(base, { rh_session: crew.session, rh_project: tenant.projectId });

      const jobHref = '/field/job?project=' + tenant.projectId + '&job=' + job.id;
      const otherHref = '/field/job?project=' + tenant.projectId + '&job=' + other.id;
      const board = await phone.open(base + '/field/board?project=' + tenant.projectId);
      assert.match(board.path, /^\/field\/board/);
      assert.equal(await phone.evaluate('!!document.querySelector(' + JSON.stringify('main a[href="' + otherHref + '"]') + ')'), false);
      const boardLink = 'main a[href="' + jobHref + '"]';
      if (mobile) {
        await activate(phone, boardLink, mobile);
      } else {
        await press(phone, boardLink, mobile);
        assert.equal(await phone.evaluate('document.querySelector(".field-modal:not([hidden]) .field-modal-full")?.getAttribute("href")'), jobHref);
        await activate(phone, '.field-modal-full', mobile);
      }

      const forms = 'nav[aria-label="Job work"] a[href^="/field/job-forms?"]';
      await activate(phone, forms, mobile);
      assert.equal(await phone.evaluate('!!document.querySelector("#job-forms a[href*=\\"panel=build\\"]")'), false);
      await phone.evaluate('document.querySelector("#jf-search").focus()');
      await phone.send('Input.insertText', { text: 'work order' });
      await activate(phone, '.jf-search button[type="submit"]', mobile);
      await activate(phone, '.jf-card[href*="starter=work-order"]', mobile);
      assert.match(await pageText(phone, '.jf-job'), /Filing on .*Elm Street repair/);
      assert.match(await pageText(phone, '.jf-sheet button[type="submit"]'), /Save to this job/);
      await phone.evaluate('document.querySelector("[name=s_0]").focus()');
      await phone.send('Input.insertText', { text: 'Flashing picked up from supplier' });
      await activate(phone, '.jf-sheet button[type="submit"]', mobile);
      assert.match(await pageText(phone, '.jf-feedback'), /Form saved to this job/);
      assert.match(await pageText(phone, '.jf-record'), /Flashing picked up from supplier/);
      assert.equal((await phone.evaluate(MEASURE(width))).overflow, false);

      await activate(phone, '#job-forms .lib-back', mobile);
      await activate(phone, forms, mobile);
      await activate(phone, 'nav[aria-label="Job forms"] a[href*="panel=records"]', mobile);
      await activate(phone, '.jf-list a[href*="record="]', mobile);
      assert.match(await pageText(phone, '.jf-record'), /Flashing picked up from supplier/);
    });
}

test('form writes require permission and the job assignment', async () => {
  const { tenant, crew, job, other } = await crewDay();
  const record = { action: 'form-fill', starter: 'work-order', job_id: job.id, s_0: 'On site' };
  const reader = await H.withRole(tenant, 'reader@example.test', ['jobs.view', 'jobs.assigned_only']);
  await team.assign(tenant.scope, { job_id: job.id, user_id: reader.userId });
  assert.equal((await reader.act('job-forms', record)).statusCode, 403);
  assert.equal((await crew.act('job-forms', { ...record, job_id: other.id })).statusCode, 404);
  assert.equal((await crew.act('job-forms', { action: 'form-save', name: 'Unauthorized template' })).statusCode, 403);
  assert.equal((await crew.act('job-forms', { action: 'form-visibility', hidden: '1' })).statusCode, 403);
  await crew.must('job-forms', record);
  await q('UPDATE field_jobs SET archived_at=NOW() WHERE workspace_id=? AND project_id=? AND id=?', [tenant.workspaceId, tenant.projectId, job.id]);
  assert.equal((await crew.act('job-forms', record)).statusCode, 409);
  assert.equal((await tenant.act('job-forms', record)).statusCode, 409);
});

test('a conflicting job or an invalid answer never creates a record', async () => {
  const { tenant, job, other } = await crewDay();
  const record = { action: 'form-fill', starter: 'job-start', job_id: job.id };
  for (const fields of [{ job: other.id }, { s_0: '2026-02-30' }, { s_2: 'unknown' }, { answers: '{' }]) {
    assert.equal((await tenant.act('job-forms', { ...record, ...fields })).statusCode, 400, JSON.stringify(fields));
  }
  const rows = await q('SELECT id FROM field_form_fills WHERE workspace_id=? AND project_id=?', [tenant.workspaceId, tenant.projectId]);
  assert.equal(rows.length, 0);
});

test('ROS opens a form and returns to the same job after save', async () => {
  const { tenant, job } = await crewDay();
  const project = tenant.projectId;
  const hub = await tenant.html('/ros/jobs/' + job.id + '/hub?project=' + project);
  const url = hub.match(/href="(\/field\/job-forms\?[^"]+)"/)?.[1]?.replaceAll('&amp;', '&');
  assert.ok(url, 'Job Hub links to Forms');
  const library = await tenant.html(url);
  const formUrl = library.match(/href="(\/field\/job-forms\?[^"]*starter=work-order[^"]*)"/)?.[1]?.replaceAll('&amp;', '&');
  assert.ok(formUrl, 'Work order is available');
  const form = await tenant.html(formUrl);
  assert.ok(form.includes('name="from" value="ros"'));
  assert.ok(form.includes('name="job_id" value="' + job.id + '"'));
  const saved = await tenant.b.post('/field/job-forms', { action: 'form-fill', panel: 'fill', project,
    from: 'ros', job_id: job.id, starter: 'work-order', s_0: 'Roof repaired' });
  assert.ok([302, 303].includes(saved.statusCode), saved.body.slice(0, 120));
  const receipt = await tenant.html(saved.headers.location);
  assert.ok(receipt.includes('Roof repaired'));
  assert.ok(receipt.includes('href="/ros/jobs/' + job.id + '?project=' + project + '"'));
});

test('the form picker matches job names within the assigned job list', async () => {
  const { tenant, crew, job } = await crewDay();
  await q("UPDATE field_jobs SET job_name=CONCAT('South wing ', id) WHERE workspace_id=? AND project_id=?", [tenant.workspaceId, tenant.projectId]);
  const result = await crew.read('job-forms', '&panel=fill&starter=work-order&job_search=South');
  assert.deepEqual(result.extra.jobs.map(row => [row.id, row.job_name]), [[job.id, 'South wing ' + job.id]]);
});

test('a stale or unassigned job is refused before writing a project template', async () => {
  const { tenant, job, other } = await crewDay();
  const editor = await H.withRole(tenant, 'lead@example.test', ['jobs.view', 'jobs.edit', 'jobs.assigned_only']);
  await team.assign(tenant.scope, { job_id: job.id, user_id: editor.userId });
  const form = { action: 'form-save', name: 'Unused copy', label: 'Decking', kind: 'whole' };
  assert.equal((await editor.act('job-forms', { ...form, job: other.id })).statusCode, 404);
  assert.equal((await editor.read('job-forms')).extra.templates.length, 0);
  assert.equal((await editor.act('job-forms', { ...form, job: 'invalid' })).statusCode, 400);
  assert.equal((await editor.read('job-forms')).extra.templates.length, 0);
});

test('customizing a copy keeps numeric question types and document visibility in the builder', async () => {
  const { tenant, job } = await crewDay();
  const saved = await tenant.must('job-forms', { action: 'form-save', name: 'Materials',
    label: ['Bundles', 'Squares'], kind: ['whole', 'decimal'], question_visibility: ['hidden', 'visible'] });
  const path = '/field/job-forms?project=' + tenant.projectId + '&job=' + job.id + '&template=' + saved.id + '&from=ros';
  const fill = await tenant.html(path + '&panel=fill');
  assert.ok(fill.includes('step="1" inputmode="numeric"'));
  assert.ok(fill.includes('step="any" inputmode="decimal"'));
  const copy = await tenant.html(path + '&panel=build');
  assert.ok(copy.includes('name="from" value="ros"'));
  assert.ok(copy.includes('value="whole" selected'));
  assert.ok(copy.includes('value="decimal" selected'));
  assert.ok(copy.includes('value="hidden" selected'));
  assert.ok(copy.includes('value="visible" selected'));
});
