// CRM pipeline delete confirm (2026-12-20, Marcos ordered): the Pipelines tab "Delete a pipeline" form gated on a
// native window.confirm() — browser automation (and embedded browsers) cannot accept it, so the click landed and
// nothing ever deleted (proven live twice on 2026-12-20; 12 empty Project 2 pipelines waited on it). The form now
// uses the shared in-app <dialog> confirm from public/rh-primitives.js ([data-rh-confirm]); the dialog names the
// pipeline chosen in the form's own select via the {name} token, filled from the field marked [data-rh-confirm-name].
// Backend semantics are unchanged: delete-pipeline still requires confirm=1 and soft-deletes to the Bulk-tab trash.
process.env.ROS_FULL_SUITE = '1';
process.env.UI_APP_LIBRARY = '1';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables, cookieFrom, browserRequest, grantTestApps } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const crm = await import('../src/crm/store.js');
let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

async function owner() {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'o@example.com', password: 'longenough123', name: 'O', workspace: 'Roof Co' } });
  const cookie = cookieFrom(res);
  await q('UPDATE workspaces SET plan = "pro"');
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '1017874' } });
  const p = await one('SELECT * FROM projects'); const u = await one('SELECT * FROM users');
  await grantTestApps(p.workspace_id, ['crm', 'field']);
  return { cookie, project: p, s: { workspaceId: p.workspace_id, projectId: p.id, userId: u.id } };
}
const get = (cookie, url) => browserRequest(app, { method: 'GET', url, headers: { cookie } });
const post = (cookie, url, payload) => browserRequest(app, { method: 'POST', url, headers: { cookie }, payload });

test('pipelines tab: the delete-pipeline form uses the in-app dialog confirm naming the chosen pipeline, never window.confirm', async () => {
  const { cookie, project, s } = await owner();
  await crm.createPipeline(s, { name: 'Empty Shell A' });
  const res = await get(cookie, `/crm/opportunities?project=${project.id}&tab=pipelines`);
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /\/static\/rh-primitives\.js/, 'the page loads the shared primitives that own the dialog');
  const i = res.body.indexOf('id="delete-pipeline"');
  assert.ok(i >= 0, 'delete-pipeline section renders');
  const section = res.body.slice(i, i + 1600);
  assert.match(section, /data-rh-confirm="[^"]*\{name\}/, 'the form carries the in-app confirm with the {name} token');
  assert.doesNotMatch(section, /window\.confirm/, 'no native confirm gates the delete');
  assert.doesNotMatch(section, /onsubmit=/, 'no inline submit handler gates the delete');
  assert.match(section, /<select name="delete_pipeline_id"[^>]*data-rh-confirm-name/, 'the pipeline select feeds the {name} token');
  assert.match(section, /name="action" value="delete-pipeline"/);
  assert.match(section, /name="confirm" value="1"/, 'the backend confirm flag still posts with the form');
});

test('rh-primitives: the delegated submit handler fills {name} from the field marked data-rh-confirm-name', () => {
  const src = fs.readFileSync('public/rh-primitives.js', 'utf8');
  assert.match(src, /data-rh-confirm-name/, 'the handler knows the name-field marker');
  assert.match(src, /\{name\}/, 'the handler substitutes the {name} token');
});

test('backend unchanged: no confirm=1 removes nothing; confirm=1 soft-deletes to the restorable trash', async () => {
  const { cookie, project, s } = await owner();
  const pipe = await crm.createPipeline(s, { name: 'Doomed Pipe' });
  const url = `/crm/opportunities?project=${project.id}`;
  const no = await post(cookie, url, { action: 'delete-pipeline', delete_pipeline_id: pipe.id });
  assert.equal(no.statusCode, 400, 'the server still refuses an unconfirmed delete');
  assert.ok(await one('SELECT id FROM crm_pipelines WHERE id=?', [pipe.id]), 'pipeline intact without confirm');
  const yes = await post(cookie, url, { action: 'delete-pipeline', delete_pipeline_id: pipe.id, confirm: '1' });
  assert.equal(yes.statusCode, 302, 'a confirmed form post lands (redirect back to the tab)');
  assert.ok(!(await one('SELECT id FROM crm_pipelines WHERE id=?', [pipe.id])), 'pipeline row removed');
  const trash = await (await import('../src/crm/bulk-w12.js')).listDeleted(s, 'pipeline');
  assert.ok(trash.some((t) => t.label === 'Doomed Pipe'), 'soft-deleted pipeline is restorable from the trash');
});
