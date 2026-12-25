// W12.1 (Board #86): Starter Brain Report button on Day-1 Setup Wizard first_job
// step in BOTH Classic (/setup/first_job) and ROS (/ros/setup/first_job).
// Pins:
//   1. Owner with empty brain -> disabled button with reason + PDF route 409 brain_empty.
//   2. Owner with a current brain document -> link whose href serves 200 application/pdf (%PDF).
//   3. Non-owner workspace admin -> NO dead-end Starter Brain Report link (routes are owner-only).
//   4. Spanish ES_APP translations exist for all four wizard-step.ejs Starter Brain Report strings.
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load } from 'cheerio';
import { createBrowser, dbAvailable, resetTables } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
process.env.HARNESS_BRAIN = '1';
process.env.STARTER_BRAIN_REPORT = '1';
process.env.HARNESS_SIGNING_KEY = 'test-wizard-starter-report';
process.env.I18N_ES = '1';

const ok = await dbAvailable();
const skip = ok ? {} : { skip: 'test database unavailable' };
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { ES_APP } = await import('../src/i18n-es.js');

let app, owner, admin, projectId;
const cookieFor = (uid, wid) => 'rh_session=' + signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });
const browserFor = (u) => createBrowser(app, { cookie: cookieFor(u.userId, u.workspaceId) });

before(async () => { if (!ok) return; app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => {
  if (!ok) return;
  await resetTables();
  owner = await createWorkspaceWithOwner({
    email: 'wiz-sbr-owner@example.com', password: 'owner-secret-password-1', workspaceName: 'Wiz SBR Co', plan: 'hosted',
  });
  await setWorkspaceApps(owner.workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [owner.workspaceId, 'Wiz SBR Project', 'wiz-sbr.example.com']);
  projectId = Number(p.insertId);
  const hash = await hashPassword('admin-secret-password-1');
  const uRes = await q("INSERT INTO users (workspace_id, email, name, password_hash, role) VALUES (?, 'wiz-sbr-admin@example.com', 'Office Admin', ?, 'admin')", [owner.workspaceId, hash]);
  const adminId = Number(uRes.insertId);
  await q("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'admin')", [owner.workspaceId, adminId]);
  admin = { userId: adminId, workspaceId: owner.workspaceId };
});

test('owner empty brain shows disabled button and PDF route refuses 409 in both shells', skip, async () => {
  const b = browserFor(owner);
  for (const base of ['/setup', '/ros/setup']) {
    const res = await b.get(`${base}/first_job?project=${projectId}`);
    assert.equal(res.statusCode, 200, `${base}: status ${res.statusCode}`);
    const $ = load(res.body);
    const btn = $('button[disabled]').filter((_, el) => $(el).text().includes('Add files to build your brain first'));
    assert.equal(btn.length, 1, `${base}: empty brain must show disabled Starter Brain Report button`);
    assert.equal($('a').filter((_, el) => $(el).text().includes('Your Starter Brain Report')).length, 0);
  }
  for (const pdf of ['/harness/brain/starter-report.pdf', '/ros/settings/brain/starter-report.pdf']) {
    const res = await b.get(`${pdf}?project=${projectId}`);
    assert.equal(res.statusCode, 409, `${pdf}: expected 409 brain_empty`);
    assert.match(String(res.body), /brain_empty/);
  }
});

test('owner non-empty brain shows link whose href returns a real PDF in both shells', skip, async () => {
  await q(
    "INSERT INTO brain_documents (workspace_id, project_id, collection, title, body_md, status) VALUES (?, ?, 'procedures', 'Roof Checklist', 'Step 1: inspect flashing.', 'current')",
    [owner.workspaceId, projectId],
  );
  const b = browserFor(owner);
  for (const base of ['/setup', '/ros/setup']) {
    const res = await b.get(`${base}/first_job?project=${projectId}`);
    assert.equal(res.statusCode, 200, `${base}: status ${res.statusCode}`);
    const $ = load(res.body);
    const link = $('a').filter((_, el) => $(el).text().includes('Your Starter Brain Report'));
    assert.equal(link.length, 1, `${base}: expected Starter Brain Report link`);
    const href = link.attr('href');
    assert.ok(href && href.includes('starter-report.pdf'), `${base}: unexpected href ${href}`);
    const pdfRes = await b.get(href);
    assert.equal(pdfRes.statusCode, 200, `${base} -> ${href}: expected 200`);
    assert.match(String(pdfRes.headers['content-type']), /application\/pdf/);
    const raw = Buffer.isBuffer(pdfRes.rawPayload) ? pdfRes.rawPayload : Buffer.from(String(pdfRes.body));
    assert.equal(raw.subarray(0, 4).toString('latin1'), '%PDF', `${base}: valid PDF header`);
  }
});

test('non-owner admin does not see a dead-end Starter Brain Report link in either shell', skip, async () => {
  await q(
    "INSERT INTO brain_documents (workspace_id, project_id, collection, title, body_md, status) VALUES (?, ?, 'procedures', 'Roof Checklist', 'Step 1: inspect flashing.', 'current')",
    [owner.workspaceId, projectId],
  );
  const b = browserFor(admin);
  for (const base of ['/setup', '/ros/setup']) {
    const res = await b.get(`${base}/first_job?project=${projectId}`);
    assert.equal(res.statusCode, 200, `${base}: status ${res.statusCode}`);
    assert.ok(!res.body.includes('starter-report.pdf'), `${base}: non-owner admin must not receive dead-end owner-only PDF link`);
    assert.ok(!res.body.includes('Your Starter Brain Report'), `${base}: non-owner admin must not see Starter Brain Report block`);
  }
});

test('Spanish ES_APP translations exist for all four wizard Starter Brain Report strings', () => {
  const keys = [
    'Your brain is built — get your report',
    'Your Starter Brain Report: what the brain built from your files, what it can already answer, and the gaps it found.',
    'Add files to build your brain first',
    'Your Starter Brain Report',
  ];
  for (const k of keys) {
    assert.ok(typeof ES_APP[k] === 'string' && ES_APP[k].trim().length > 0, `missing ES_APP translation for: ${k}`);
    assert.notEqual(ES_APP[k], k, `ES_APP translation must be Spanish, not English echo: ${k}`);
  }
});
