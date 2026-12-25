// ROS /ros/estimates Insurance Estimates (field_estimates) parity + Spanish I18N_ES completeness on all estimating/sketch templates.
process.env.ROS_FULL_SUITE = '1';
process.env.UI_APP_LIBRARY = '1';
process.env.CRM_I18N_PAGE_BODIES = '1';
process.env.I18N_ES = '1';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';

const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { buildApp } = await import('../src/app.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const { createJobTx } = await import('../src/field/store.js');
const { createEstimate, saveArea, saveItems, readEstimate } = await import('../src/field/estimating.js');
const { createDocument } = await import('../src/crm/payments.js');
const { createRosStoreAdapter } = await import('../src/ros/ros-store-adapter.js');
const { missingFor } = await import('../src/i18n.js');
const team = await import('../src/field/team.js');

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

let app, browser, workspaceId, ownerId, projectA, projectB, scopeA, jobA, insEst, crmEst;

before(async () => {
  await ensureTestDb();
  await resetTables();
  const created = await createWorkspaceWithOwner({
    email: 'ros-ins-est@example.com',
    password: 'ros-ins-est-fixture-123',
    workspaceName: 'Central Restoration',
  });
  workspaceId = created.workspaceId;
  ownerId = created.userId;
  await setWorkspaceApps(workspaceId, APP_KEYS);

  const mkProject = async (name) => (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, name, `${name.toLowerCase()}.example`])).insertId;
  projectA = await mkProject('Lexington');
  projectB = await mkProject('OtherBranch');
  scopeA = { workspaceId, projectId: projectA, userId: ownerId, role: 'owner', canMoney: true };

  jobA = (await createJobTx(scopeA, { customer_name: 'Sample Homeowner', description: '29ga metal roof hail claim', status: 'Needs Bid' })).id;
  const jobRow = await one('SELECT * FROM field_jobs WHERE workspace_id=? AND project_id=? AND id=?', [workspaceId, projectA, jobA]);

  insEst = await createEstimate(scopeA, { job_id: jobA, name: '100 Main Hail Claim', kind: 'structure' });
  let cur = await readEstimate(scopeA, insEst.id);
  const area = (await saveArea(scopeA, { id: insEst.id, revision: cur.estimate.revision, area: { kind: 'roof', name: 'Main Roof', geometry: {} } })).area;
  cur = await readEstimate(scopeA, insEst.id);
  await saveItems(scopeA, {
    id: insEst.id,
    revision: cur.estimate.revision,
    item: {
      area_id: area.id,
      kind: 'item',
      description: '29 ga corrugated rib metal roofing',
      action: 'remove_replace',
      unit: 'SQ',
      quantity_source: 'typed',
      quantity: 28,
      unit_materials_cents: 26500,
      unit_labor_cents: 21500,
      depreciation: { type: 'pct', pct: 10, recoverable: true },
    },
  });

  crmEst = await createDocument(scopeA, { kind: 'estimate', contact_id: jobRow.contact_id, field_job_id: jobA, title: 'Gutter guard add-on' });

  app = await buildApp({ logger: false });
  const cookie = 'rh_session=' + signSession({ uid: ownerId, wid: workspaceId, sv: 0, exp: Date.now() + 86400000 });
  browser = createBrowser(app, { cookie });
});

after(async () => {
  await app?.close();
  await closePool();
});

test('/ros/estimates surfaces field_estimates under kind=insurance & kind=all with RCV/Net claim totals, editor links, and strict project/role isolation', async () => {
  const fullEst = await readEstimate(scopeA, insEst.id);
  assert.ok(fullEst.totals.rcv_cents > 1000000, 'fixture insurance estimate has >$10,000 RCV');

  // 1. kind=insurance tab shows ONLY field_estimates with real RCV & Net claim and direct /field/estimate link
  const insRes = await browser.get(`/ros/estimates?project=${projectA}&kind=insurance`);
  assert.equal(insRes.statusCode, 200, insRes.body.slice(0, 240));
  assert.match(insRes.body, /100 Main Hail Claim/);
  assert.doesNotMatch(insRes.body, /Gutter guard add-on/);
  assert.ok(insRes.body.includes(`/field/estimate?project=${projectA}&amp;id=${insEst.id}`), 'links directly to field/estimate editor');
  assert.match(insRes.body, /RCV \$/);
  assert.match(insRes.body, /Net claim \$/);

  // 2. kind=all includes both the insurance estimate (with its RCV amount) and the CRM estimate
  const allRes = await browser.get(`/ros/estimates?project=${projectA}&kind=all`);
  assert.equal(allRes.statusCode, 200);
  assert.match(allRes.body, /100 Main Hail Claim/);
  assert.match(allRes.body, /Gutter guard add-on/);
  assert.match(allRes.body, /Insurance estimates/);

  // 3. Cross-project isolation
  const otherRes = await browser.get(`/ros/estimates?project=${projectB}&kind=insurance`);
  assert.equal(otherRes.statusCode, 200);
  assert.doesNotMatch(otherRes.body, /100 Main Hail Claim/);

  // 4. Role without money.view is denied /ros/estimates and store adapter redacts fieldEstimates
  const crewIns = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [workspaceId, 'ros-crew-nomoney@example.com', hashPassword('crew-pass-12345'), 'Crew NoMoney', 'member']);
  const crewUid = Number(crewIns.insertId);
  const roleRow = await team.createRole({ workspaceId, projectId: projectA, userId: ownerId }, { name: 'JobsOnly', permissions: ['jobs.view', 'documents.view'] });
  await team.setUserRole({ workspaceId, projectId: projectA, userId: ownerId }, { user_id: crewUid, role_id: roleRow.id });

  const crewCookie = 'rh_session=' + signSession({ uid: crewUid, wid: workspaceId, sv: 0, exp: Date.now() + 86400000 });
  const crewBrowser = createBrowser(app, { cookie: crewCookie });
  const denied = await crewBrowser.get(`/ros/estimates?project=${projectA}&kind=insurance`);
  assert.equal(denied.statusCode, 403);
  assert.doesNotMatch(denied.body, /100 Main Hail Claim/);

  const adapterWithMoney = createRosStoreAdapter({ workspaceId, projectId: projectA, userId: ownerId, role: 'owner', canMoney: true });
  const listed = await adapterWithMoney.listEstimatesData({ projectId: projectA });
  assert.equal(listed.fieldEstimates.length, 1);
  assert.equal(listed.fieldEstimates[0].rcv_cents, fullEst.totals.rcv_cents);

  const adapterNoMoney = createRosStoreAdapter({ workspaceId, projectId: projectA, userId: crewUid, role: 'member', canMoney: false });
  const redacted = await adapterNoMoney.listEstimatesData({ projectId: projectA });
  assert.deepEqual(redacted.fieldEstimates, []);
});

test('Spanish I18N_ES=1 has zero missing translation keys across all estimating, sketch, catalog, trades, and ROS estimate templates', () => {
  const templates = [
    'views/partials/est-totals.ejs',
    'views/partials/est-quick-entry.ejs',
    'views/partials/est-estimate-mode.ejs',
    'views/partials/est-lines.ejs',
    'views/partials/est-line-form.ejs',
    'views/partials/est-sketch.ejs',
    'views/partials/est-sheet.ejs',
    'views/partials/est-revisions.ejs',
    'views/partials/ros-sales-records.ejs',
    'views/ros/page-estimates.ejs',
    'views/tools/field-catalog.ejs',
    'views/tools/field-trades.ejs',
    'views/tools/field-estimate.ejs',
  ];
  const trRe = /(?:\btr|\bbt|\bct|\bcrewTr|\bmnT|\btrL)\(\s*'((?:[^'\\]|\\.)*)'/g;
  const unescape = (s) => s.replace(/\\'/g, "'").replace(/\\\\/g, '\\').replace(/\\n/g, '\n');
  const offenders = [];
  for (const rel of templates) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const keys = new Set();
    let m;
    trRe.lastIndex = 0;
    while ((m = trRe.exec(src))) keys.add(unescape(m[1]));
    const miss = missingFor('es', [...keys]);
    if (miss.length) offenders.push(`${rel}: ${miss.join(' | ')}`);
  }
  assert.deepEqual(offenders, []);
});
