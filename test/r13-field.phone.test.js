// test/r13-field.phone.test.js — round 13 track 4: every page this track touched works at 390px wide with no sideways
// scroll (headless Chrome, skipped when Chrome is not installed), and the new pages sit in the phone More sheet.
// Pages: Calendar (month + agenda), Dispatch, Maintenance Plans (list + one plan with visits and invoices), Job Board
// (cards with a cover photo and a work type), Job header (cover, work type, subcontractor), Team activity,
// Appointments, Organize, Team groups and the Import Sheet.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-r13-phone-'));
process.env.FILE_STORAGE_DIR = STORE;
delete process.env.FILE_DRIVE_PARENT_ID;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const { mobileNav } = await import('../src/ui/mobile-nav.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');

let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(resetTables);

test('the new pages are in the phone More sheet (Jobs and Money groups)', () => {
  const nav = mobileNav({ app: 'field' });
  const hrefs = nav.groups.flatMap(g => g.links.map(l => l.href));
  assert.ok(hrefs.includes('/field/plans'), 'Maintenance Plans in More');
  assert.ok(hrefs.includes('/field/activity'), 'Team Activity in More');
});

const hasChrome = fs.existsSync(DEFAULT_CHROME);
test('390px: no sideways scroll on calendar, dispatch, plans, board, job header and the other r13 pages; desktop keeps its rail', { skip: hasChrome ? false : `Chrome not found at ${DEFAULT_CHROME}` }, async () => {
  const t = await H.tenant();
  await t.must('organize', { action: 'create-work-type', name: 'Commercial facility maintenance (quarterly)' });
  const job = await t.must('board', { action: 'create', customer_name: 'Philippa Longname-Phoneworthy', address: '1234 Extraordinarily Long Boulevard Name, Suite 5600, Richmond, KY 40475' });
  const up = await t.upload({ job_id: job.id, stage: 'before' });
  assert.ok([200, 201].includes(up.statusCode), up.body);
  const photoId = Number((await one('SELECT id FROM field_photos WHERE job_id=?', [job.id])).id);
  const crew = await t.must('work-orders', { action: 'create-crew', name: 'Subcontracted gutter and downspout crew' });
  await t.must('work-orders', { action: 'add-member', crew_id: crew.id, name: 'Bartholomew Subcontractorson', company: 'Bartholomew Gutters and Downspouts Incorporated', kind: 'sub' });
  const sub = await one("SELECT id FROM field_crew_members WHERE kind='sub'");
  await t.must('job', { action: 'set-job-meta', job_id: job.id, cover_photo_id: photoId, work_type: 'Commercial facility maintenance (quarterly)', subcontractor_member_id: sub.id });
  const today = new Date().toISOString().slice(0, 10);
  const plan = await t.must('plans', { action: 'create-plan', job_id: job.id, name: 'Quarterly commercial facility roof and gutter maintenance walk', rrule: 'FREQ=WEEKLY;BYDAY=MO,TH', start_date: today, visit_time: '09:00', horizon_weeks: '4', make_work_orders: '1', crew_id: crew.id });
  await t.must('plans', { action: 'set-invoice', plan_id: plan.id, invoice_rrule: 'FREQ=WEEKLY', line_description_0: 'Facility maintenance visit with full gutter flush and roof walk report', line_quantity_0: '1', line_price_0: '1250.00' });
  const visit = await one('SELECT id FROM field_plan_visits WHERE plan_id=? ORDER BY id LIMIT 1', [plan.id]);
  await t.must('plans', { action: 'move-visit', visit_id: visit.id, date: today, time: '15:45' });
  await team.createGroup(t.scope, { name: 'Facilities crew' });

  const P = t.projectId; const month = today.slice(0, 7);
  const pages = [
    `/field/calendar?project=${P}&view=month&month=${month}`, `/field/calendar?project=${P}&view=agenda`, `/field/dispatch?project=${P}`,
    `/field/plans?project=${P}`, `/field/plans?project=${P}&plan=${plan.id}`, `/field/board?project=${P}`, `/field/job?project=${P}&job=${job.id}`,
    `/field/activity?project=${P}`, `/field/activity?project=${P}&tab=appointments`, `/field/organize?project=${P}`, `/field/team?project=${P}&tab=groups`, `/field/import?project=${P}`,
  ];
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const phone = await launchPhone({ width: 390, height: 844, mobile: false, scale: 1 });
  try {
    await phone.setCookies(base, { rh_session: t.session, rh_project: P });
    for (const url of pages) {
      const m = await phone.open(base + url);
      assert.equal(m.overflow, false, `${url}: page scrolls sideways (${m.sw}px) ${JSON.stringify(m.offenders)}`);
      assert.ok(m.tabsVisible, `${url}: bottom tabs`);
    }
    await phone.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    for (const url of [pages[3], pages[5], pages[6]]) {
      const d = await phone.open(base + url);
      assert.equal(d.tabsVisible, false, `${url}: no bottom tabs on desktop`);
      assert.equal(d.mHeadVisible, false, `${url}: no phone head on desktop`);
    }
  } finally { await phone.close(); }
});
