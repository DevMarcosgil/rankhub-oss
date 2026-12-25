// test/r12-jobs.checklists.test.js — round 12 track 2, BQ-25 inspection forms: dropdown (options per item), date and
// paragraph items on templates and job checklists; a bad date or option is a 400 naming the item; a completed checklist
// prints as a PDF (same bytes for the same checklist, photo items embed their thumbnails, no money), and an
// assigned-only login gets a 404 for a checklist on a job it is not on. Fixture names are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const extras = await import('../src/field/checklists-extra.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, `${tool} ${payload.action}: ${r.body}`); return r.json().result; };
  return { b, act, must, scope: { workspaceId, projectId, userId } };
}
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS forms' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'forms.example']);
  return { workspaceId, userId, projectId: p.insertId, ...client(userId, workspaceId, p.insertId) };
}
// A JPEG pdf-lib can embed (SOI, JFIF, DQT, SOF0 8x6 one component, SOS, EOI). No pixels are decoded anywhere.
const seg = (m, body) => { const h = Buffer.alloc(4); h[0] = 0xff; h[1] = m; h.writeUInt16BE(body.length + 2, 2); return Buffer.concat([h, body]); };
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1')), seg(0xdb, Buffer.alloc(65, 1)),
  seg(0xc0, Buffer.from([8, 0, 6, 0, 8, 1, 1, 0x11, 0])), seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])), Buffer.from([0x12, 0x34, 0x56, 0xff, 0xd9])]);
// Every stream of a PDF, inflated when compressed, as latin1 text (for "no money printed").
function pdfText(buf) {
  const s = buf.toString('latin1'); let out = s; let at = 0;
  for (;;) {
    const a = s.indexOf('stream', at); if (a < 0) break;
    const start = s[a + 6] === '\r' ? a + 8 : a + 7; const end = s.indexOf('endstream', start); if (end < 0) break;
    try { out += zlib.inflateSync(buf.subarray(start, end)).toString('latin1'); } catch { /* not compressed */ }
    at = end + 9;
  }
  return out.replace(/<([0-9A-Fa-f]+)> Tj/g, (_, h) => `(${Buffer.from(h, 'hex').toString('latin1')}) Tj`); // pdf-lib writes text as hex
}

async function inspection(t) {
  const job = await t.must('board', { action: 'create', customer_name: 'Fern Form', address: '1 Fake St', price: '12345.67' });
  const tpl = await t.must('checklists', {
    action: 'create-template', name: 'Roof inspection',
    item_text: ['Shingle condition', 'Inspection date', 'Findings', 'Gutter photo', ''],
    item_kind: ['dropdown', 'date', 'paragraph', 'photo', 'check'],
    item_options: ['Good, Fair, Poor', '', '', '', ''],
    item_stage: ['', '', '', '', ''],
  });
  return { job, tpl };
}

test('BQ-25: dropdown / date / paragraph kinds on a template; options are stored and copied to the job; one option is refused', async () => {
  const t = await tenant();
  assert.ok(['dropdown', 'date', 'paragraph'].every(k => extras.ITEM_KINDS.includes(k)));
  const { job, tpl } = await inspection(t);
  const items = await q('SELECT position, kind, options FROM field_checklist_template_items WHERE template_id=? ORDER BY position', [tpl.id]);
  assert.deepEqual(items.map(i => i.kind), ['dropdown', 'date', 'paragraph', 'photo']);
  assert.deepEqual(JSON.parse(items[0].options), ['Good', 'Fair', 'Poor']);
  assert.equal(items[1].options, null);

  // A dropdown with one option: 400 naming the item; no template is written.
  const before = Number((await one('SELECT COUNT(*) AS n FROM field_checklist_templates')).n);
  const bad = await t.act('checklists', { action: 'create-template', name: 'Bad', item_text: ['Pick one'], item_kind: ['dropdown'], item_options: ['Only'] });
  assert.equal(bad.statusCode, 400, bad.body);
  assert.match(bad.json().error, /Item 1 \("Pick one"\): a dropdown needs at least two options/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_checklist_templates')).n), before);

  // Editing keeps the options of the rows sent.
  await t.must('checklists', { action: 'update-template', template_id: tpl.id, name: 'Roof inspection', item_text: ['Shingle condition', 'Inspection date'], item_kind: ['dropdown', 'date'], item_options: ['Good\nPoor', ''] });
  assert.deepEqual(JSON.parse((await one('SELECT options FROM field_checklist_template_items WHERE template_id=? AND position=1', [tpl.id])).options), ['Good', 'Poor']);

  // From the template onto the job: options travel with the item.
  const list = await t.must('job', { action: 'add-checklist', job_id: job.id, template_id: tpl.id });
  const copied = await one("SELECT options FROM field_checklist_items WHERE checklist_id=? AND kind='dropdown'", [list.id]);
  assert.deepEqual(JSON.parse(copied.options), ['Good', 'Poor']);
  // A new dropdown item on the job takes its own options; one without is refused naming it.
  const added = await t.must('job', { action: 'add-item', checklist_id: list.id, text: 'Flashing', kind: 'dropdown', options: 'OK, Replace' });
  assert.deepEqual(JSON.parse((await one('SELECT options FROM field_checklist_items WHERE id=?', [added.id])).options), ['OK', 'Replace']);
  const noOpts = await t.act('job', { action: 'add-item', checklist_id: list.id, text: 'Vents', kind: 'dropdown' });
  assert.equal(noOpts.statusCode, 400);
  assert.match(noOpts.json().error, /"Vents": a dropdown needs at least two options/);
  // The job page offers a select for the dropdown and a date input for the date.
  const html = (await t.b.get(`/field/job?project=${t.projectId}&job=${job.id}&tab=checklists`)).body;
  assert.match(html, /<select name="value" aria-label="Answer"><option value="">—<\/option><option >Good<\/option><option >Poor<\/option><\/select>/);
  assert.match(html, /<input type="date" name="value"/);
});

test('BQ-25: each new kind validates its value; a bad date or option is a 400 naming the item; a good one checks it off', async () => {
  const t = await tenant();
  const { job, tpl } = await inspection(t);
  const list = await t.must('job', { action: 'add-checklist', job_id: job.id, template_id: tpl.id });
  const items = await q('SELECT id, kind, text FROM field_checklist_items WHERE checklist_id=? ORDER BY position', [list.id]);
  const by = k => items.find(i => i.kind === k);

  const badOpt = await t.act('job', { action: 'set-value', item_id: by('dropdown').id, value: 'Excellent' });
  assert.equal(badOpt.statusCode, 400);
  assert.match(badOpt.json().error, /^"Shingle condition": Pick one of: Good, Fair, Poor/);
  const badDate = await t.act('job', { action: 'set-value', item_id: by('date').id, value: '2026-02-30' });
  assert.equal(badDate.statusCode, 400);
  assert.match(badDate.json().error, /^"Inspection date": Enter a date like/);
  const badDate2 = await t.act('job', { action: 'set-value', item_id: by('date').id, value: 'next tuesday' });
  assert.equal(badDate2.statusCode, 400);
  assert.equal(Number((await one('SELECT done FROM field_checklist_items WHERE id=?', [by('date').id])).done), 0, 'nothing written on a refusal');

  await t.must('job', { action: 'set-value', item_id: by('dropdown').id, value: 'fair' });
  await t.must('job', { action: 'set-value', item_id: by('date').id, value: '2026-10-06' });
  await t.must('job', { action: 'set-value', item_id: by('paragraph').id, value: 'Two cracked tabs on the north slope.\r\nFlashing loose at the chimney.' });
  const rows = await q('SELECT kind, value, done FROM field_checklist_items WHERE checklist_id=? ORDER BY position', [list.id]);
  assert.equal(rows[0].value, 'Fair', 'a dropdown answer is stored as the option itself');
  assert.equal(rows[1].value, '2026-10-06');
  assert.equal(rows[2].value, 'Two cracked tabs on the north slope.\nFlashing loose at the chimney.');
  assert.deepEqual(rows.slice(0, 3).map(r => Number(r.done)), [1, 1, 1]);
  const tooLong = await t.act('job', { action: 'set-value', item_id: by('paragraph').id, value: 'x'.repeat(5001) });
  assert.equal(tooLong.statusCode, 400);
  assert.match(tooLong.json().error, /^"Findings": Keep it to 5000 characters/);
  // A check item still takes no value.
  const plainList = await t.must('job', { action: 'add-checklist', job_id: job.id, name: 'Plain', items: 'Sweep' });
  const plain = await one('SELECT id FROM field_checklist_items WHERE checklist_id=?', [plainList.id]);
  assert.equal((await t.act('job', { action: 'set-value', item_id: plain.id, value: 'x' })).statusCode, 400);
});

test('BQ-25: the completed checklist prints as a PDF: deterministic bytes, photo thumbnails, no money; assigned-only 404s another job', async () => {
  const t = await tenant();
  const { job, tpl } = await inspection(t);
  const list = await t.must('job', { action: 'add-checklist', job_id: job.id, template_id: tpl.id });
  const items = await q('SELECT id, kind FROM field_checklist_items WHERE checklist_id=? ORDER BY position', [list.id]);
  const by = k => items.find(i => i.kind === k);
  await t.must('job', { action: 'set-value', item_id: by('dropdown').id, value: 'Good' });
  await t.must('job', { action: 'set-value', item_id: by('date').id, value: '2026-10-06' });
  await t.must('job', { action: 'set-value', item_id: by('paragraph').id, value: 'All fine.' });
  await t.must('job', { action: 'toggle-item', item_id: by('photo').id, done: '1' });
  for (let i = 0; i < 2; i++) {
    await q('INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, stage, created_by, checklist_item_id, thumb, taken_at) VALUES (?,?,?,?,?,?,?,?,?)',
      [t.workspaceId, t.projectId, job.id, crypto.randomUUID(), 'after', t.userId, by('photo').id, JPEG, `2026-10-0${i + 1} 12:00:00`]);
  }
  // The page shows the PDF button once every item is done.
  const html = (await t.b.get(`/field/job?project=${t.projectId}&job=${job.id}&tab=checklists`)).body;
  assert.ok(html.includes(`href="/field/checklist/${list.id}.pdf?project=${t.projectId}"`), 'PDF button');

  const a = await t.b.get(`/field/checklist/${list.id}.pdf?project=${t.projectId}`);
  assert.equal(a.statusCode, 200, a.body);
  assert.match(a.headers['content-type'], /application\/pdf/);
  const bytes = a.rawPayload;
  assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
  const again = await t.b.get(`/field/checklist/${list.id}.pdf?project=${t.projectId}`);
  assert.equal(crypto.createHash('sha256').update(again.rawPayload).digest('hex'), crypto.createHash('sha256').update(bytes).digest('hex'), 'same checklist, same bytes');
  const text = pdfText(bytes);
  assert.equal((text.match(/\/Subtype \/Image/g) || []).length, 2, 'both photo thumbnails are embedded');
  assert.match(text, /Roof inspection/);
  assert.match(text, /Answer: Good/);
  // Only the printed strings (Tj operands); image and font bytes may hold a '$' by chance.
  const printed = [...text.matchAll(/\(((?:[^()\\]|\\.)*)\) Tj/g)].map(m => m[1]).join('\n');
  assert.match(printed, /Answer: Good/);
  assert.ok(!/\$|12,?345/.test(printed), `no money in the PDF: ${printed}`);

  // Pure: a fixed fixture gives fixed bytes.
  const fixture = { list: { name: 'Fixed', progress: { done: 1, total: 1 }, items: [{ id: 1, position: 1, text: 'Step', kind: 'date', done: 1, value: '2026-01-02', done_by_name: 'Ann', done_at_et: '2026-01-02 09:00' }] }, job: { job_code: 'J-1', status: 'Sold' } };
  const p1 = await extras.checklistPdf(fixture); const p2 = await extras.checklistPdf(fixture);
  assert.ok(p1.equals(p2), 'deterministic for a fixed fixture');

  // Assigned-only crew: 404 on a job it is not assigned to (same as a missing checklist); signed out: 401.
  const crewUser = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'crew@example.com', hashPassword('longenough123'), 'Cy Crew', 'member']);
  const role = await team.createRole(t.scope, { name: 'Crew only', permissions: ['jobs.view', 'jobs.assigned_only'] });
  await team.setUserRole(t.scope, { user_id: crewUser.insertId, role_id: role.id });
  const crew = client(crewUser.insertId, t.workspaceId, t.projectId);
  assert.equal((await crew.b.get(`/field/checklist/${list.id}.pdf?project=${t.projectId}`)).statusCode, 404);
  await team.assign(t.scope, { job_id: job.id, user_id: crewUser.insertId });
  assert.equal((await crew.b.get(`/field/checklist/${list.id}.pdf?project=${t.projectId}`)).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: `/field/checklist/${list.id}.pdf?project=${t.projectId}`, headers: { accept: 'application/json' } })).statusCode, 401);
});
