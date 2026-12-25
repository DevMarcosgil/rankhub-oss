// CRM redesign: the CRM app drops the Briefing skin for its own slate-and-blue look; other apps load their own skin.
// Add/New sections stay plain <details> forms, so field names and the API do not change.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { grantTestApps, dbAvailable, resetTables, cookieFrom, browserRequest } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { one, closePool } = await import('../src/db.js');

let app; let cookie;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); await closePool(); });
beforeEach(async () => {
  await resetTables();
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'look@example.com', password: 'longenough123', name: 'U', workspace: 'Look Co' } });
  cookie = cookieFrom(res);
  const owner = await one('SELECT workspace_id FROM users WHERE email = ?', ['look@example.com']);
  await grantTestApps(owner.workspace_id, ['crm', 'books']);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'look.example.com', name: 'Look Co' } });
});
const get = (url) => app.inject({ method: 'GET', url, headers: { cookie } });

test('CRM loads its own skin and font, never Briefing', async () => {
  const b = (await get('/crm/contacts')).body;
  assert.doesNotMatch(b, /briefing\.css/);
  assert.match(b, /skin-crm\.css/);
  assert.match(b, /family=Inter/);
  assert.match(b, /<body class="app classic-unified" data-app="crm"/);
  assert.match(b, /<nav class="classic-side-foot" aria-label="Workspace settings">/);
});

test('Books loads its own skin and never loads CRM styling', async () => {
  const b = (await get('/books/home')).body;
  assert.match(b, /skin-books\.css/);
  assert.match(b, /<body class="app classic-unified" data-app="books"/);
  assert.doesNotMatch(b, /skin-crm\.css/);
  assert.doesNotMatch(b, /workspace\.css/);
  assert.doesNotMatch(b, /class="crm-rail-foot"/);
});

test('contacts list leads with the data: filters and exports sit behind pills', async () => {
  const b = (await get('/crm/contacts')).body;
  assert.match(b, /class="list-toolbar"/);
  assert.match(b, /<summary class="pill-btn">\s*Filters/);
  assert.match(b, /<summary class="pill-btn">\s*More/);
});

test('conversations opens on the inbox, with no KPI row above it', async () => {
  const b = (await get('/crm/conversations')).body;
  assert.match(b, /class="inbox"/);
  assert.match(b, /class="pill-menu inbox-filters"/);
  assert.equal(b.slice(0, b.indexOf('class="inbox"')).includes('class="kpi"'), false);
});

test('the drawer behaviour only runs on CRM and closes sections opened for an empty list', () => {
  const js = fs.readFileSync('public/app.js', 'utf8');
  assert.match(js, /getAttribute\('data-app'\) !== 'crm'/);
  assert.match(js, /\[\?&\]\(add\|compose\|new\|error\)=/);
});
