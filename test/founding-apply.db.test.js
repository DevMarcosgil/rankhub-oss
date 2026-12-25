// Founding application phone bug (Dec 20, 2026): the /signup application form
// labels Phone "(optional)", but POST /founding/apply inserted `phone || null`
// into crm_contacts.phone, which is VARCHAR(40) NOT NULL DEFAULT '' (migration
// 051) — a phoneless application died with HTTP 500 ER_BAD_NULL_ERROR and the
// lead was lost. The established CRM pattern for a phoneless contact is ''
// (the column default; cf. reputation.js / review-ai.js inserts that omit the
// column). This suite is the discriminating test: it fails on the old handler
// (500, nothing stored) and passes on the fix.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';

await ensureTestDb();
const { q, one, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');

let app, browser;
const BASE = { name: 'ZZ Test Applicant', business: 'ZZ Test Roofing LLC', email: 'zz-founding@example.com', trade: 'Roofing', area: 'Lexington KY', tier: 'self' };

before(async () => {
  await resetTables();
  const { workspaceId } = await createWorkspaceWithOwner({ email: 'owner@example.org', password: 'temporary1!test', workspaceName: 'Apply Test', plan: 'internal' });
  // The handler stores applications on the platform's fixed Project 28.
  await q('INSERT INTO projects (id, workspace_id, name, domain) VALUES (28, ?, ?, ?)', [workspaceId, 'AI My Pros', 'aimypros.com']);
  app = await buildApp({ logger: false });
  browser = createBrowser(app);
});
after(async () => { await app?.close(); await closePool(); });

test('application WITHOUT a phone is stored, phone as empty string', async () => {
  const res = await browser.post('/founding/apply', { ...BASE });
  assert.equal(res.statusCode, 303, `expected redirect after a stored application, got ${res.statusCode}: ${res.body.slice(0, 200)}`);
  assert.match(res.headers.location || '', /\/signup\?applied=1/);
  const row = await one('SELECT * FROM crm_contacts WHERE project_id = 28 AND email = ?', [BASE.email]);
  assert.ok(row, 'contact row stored');
  assert.equal(row.source, 'founding-application');
  assert.equal(row.phone, '', 'phoneless contact stores the column default empty string, never NULL');
  const act = await one('SELECT * FROM crm_activity WHERE entity_id = ? AND action = ?', [row.id, 'founding.application']);
  assert.ok(act, 'activity note stored');
  assert.match(act.detail, /Trade: Roofing/);
});

test('application WITH a phone still stores it (no regression)', async () => {
  const res = await browser.post('/founding/apply', { ...BASE, email: 'zz-founding-phone@example.com', phone: '+1 859-555-0100' });
  assert.equal(res.statusCode, 303, `got ${res.statusCode}: ${res.body.slice(0, 200)}`);
  const row = await one('SELECT * FROM crm_contacts WHERE project_id = 28 AND email = ?', ['zz-founding-phone@example.com']);
  assert.ok(row, 'contact row stored');
  assert.equal(row.phone, '+1 859-555-0100');
});

test('required fields are still enforced (missing trade -> 400, nothing stored)', async () => {
  const { trade, ...rest } = { ...BASE, email: 'zz-founding-notrade@example.com' };
  const res = await browser.post('/founding/apply', rest);
  assert.equal(res.statusCode, 400, `got ${res.statusCode}`);
  const row = await one('SELECT * FROM crm_contacts WHERE email = ?', ['zz-founding-notrade@example.com']);
  assert.equal(row, null);
});
