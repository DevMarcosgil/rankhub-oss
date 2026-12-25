// test/crm.lane-j-off.test.js - lane J (W10.9) with every flag off (the default): the page and the tool do not exist, the New timer form
// and the Connections tab carry no new key and no new markup, and the delivery log is the plain 50-row list. Needs MariaDB.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { config } = await import('../src/config.js');
Object.assign(config.crm, { projectLists: false, webhookLogFilter: false, countdownTemplates: false });
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

test('flags off: no project lists page, no filter, no presets', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'ljoff@example.com', password: 'longenough123', workspaceName: 'Off' });
  const pid = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Roofing', 'ljoff.example'])).insertId);
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const page = await b.get(`/crm/project-lists?format=json&project=${pid}`);
  assert.ok([404, 200].includes(page.statusCode));
  if (page.statusCode === 200) assert.notEqual(page.json().view, 'crm-project-lists');
  const conn = (await b.get(`/crm/workflows?format=json&project=${pid}&tab=connections&dstatus=failed`)).json().extra;
  assert.equal(conn.deliveryFilter, undefined);
  const html = await b.get(`/crm/workflows?project=${pid}&tab=connections`);
  assert.ok(!html.body.includes('data-delivery-filter'));
  const cd = (await b.get(`/crm/countdown-timers?format=json&project=${pid}&add=1&template=offer-24h`)).json().extra;
  assert.equal(cd.prefill, null);
  assert.deepEqual(cd.templates, []);
  const form = await b.get(`/crm/countdown-timers?project=${pid}&add=1&template=offer-24h`);
  assert.ok(!form.body.includes('data-timer-templates'));
});
