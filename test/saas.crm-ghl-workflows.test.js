// GoHighLevel import, part 2: every contact with every email/phone/tag/source, and workflows as draft shells.
// A fake GoHighLevel answers over a stubbed fetch; any non-GET request fails the test. Real GHL is never called.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.GHL_PIT = 'test-main-token';
process.env.GHL_LOCATION_ID = 'LOC_MAIN';
process.env.GHL_PIT_REALTY = 'test-realty-token';
process.env.GHL_LOCATION_ID_REALTY = 'LOC_REALTY';

const { dbAvailable, resetTables, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { runGhlImport, normContact, mergeContact, fetchWorkflows, ghlSources, WORKFLOW_NOTE } = await import('../src/crm/ghl-import.js');
const wf = await import('../src/crm/workflows.js');
const { tick } = await import('../src/jobs.js');

function fakeGhl() {
  const calls = [];
  const realty = {
    pipelines: [{ id: 'P_R', name: 'Buyers', stages: [{ id: 'S_R1', name: 'New', position: 0 }] }],
    opps: [{ id: 'O_R1', name: 'Buyer deal', status: 'open', monetaryValue: 1, pipelineId: 'P_R', pipelineStageId: 'S_R1', contactId: 'R0', contact: { id: 'R0', name: 'Realty 0', email: 'r0@example.com' } }],
    contacts: {},
    allContacts: [],
    workflows: [
      { id: 'WF_R1', name: 'New buyer nurture', status: 'published', version: 3, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-02-01T00:00:00.000Z', locationId: 'LOC_REALTY' },
      { id: 'WF_R2', name: 'Seller follow up', status: 'draft', version: 1, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z', locationId: 'LOC_REALTY' },
    ],
    workflowsStatus: 200,
  };
  // 230 realty contacts: three pages by cursor. R0 is also on a deal (its full record adds phones and a source).
  for (let i = 0; i < 230; i++) {
    realty.allContacts.push({
      id: `R${i}`, firstName: 'Realty', lastName: String(i), email: `r${i}@example.com`, phone: `+1555000${String(i).padStart(4, '0')}`,
      source: i % 2 ? 'Facebook Lead Ad' : 'Zillow', tags: ['Imported', i % 3 ? 'buyer' : 'seller'],
      ...(i === 0 ? { additionalEmails: ['r0.work@example.com', { email: 'R0.HOME@example.com' }, 'not-an-email', 'r0@example.com'], additionalPhones: [{ phone: '+1 (555) 999-0000' }, '+15559990000', '+15550000000'] } : {}),
      ...(i === 1 ? { email: 'r0@example.com' } : {}), // shares R0's email: kept as an extra email, never dropped
    });
  }
  const main = {
    pipelines: [{ id: 'P_M', name: 'Roof Leads', stages: [{ id: 'S_M', name: 'Inspection', position: 0 }] }],
    opps: [],
    contacts: {},
    allContacts: [
      { id: 'M1', contactName: 'Main One', email: 'm1@example.com', phone: '+15551110001', source: 'Website form', tags: ['roof'], additionalPhones: ['+15551110002'] },
      { id: 'M2', companyName: 'Acme Property', phone: '+15551110003' },
    ],
    workflows: [
      { id: 'WF_M1', name: 'Roof estimate follow up', status: 'published', version: 7, updatedAt: '2026-03-01T00:00:00.000Z' },
      { id: 'WF_M2', name: 'Realty referral intro', status: 'draft', version: 1, updatedAt: '2026-03-01T00:00:00.000Z' },
    ],
    workflowsStatus: 200,
  };
  const byLoc = { LOC_REALTY: realty, LOC_MAIN: main };
  const tokenLoc = { 'test-realty-token': 'LOC_REALTY', 'test-main-token': 'LOC_MAIN' };
  const json = (body, status = 200) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => body });
  const http = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', version: init.headers?.Version });
    if ((init.method || 'GET') !== 'GET' || init.body) throw new Error(`non-GET request to GHL: ${init.method}`);
    const u = new URL(url);
    assert.equal(u.origin, 'https://services.leadconnectorhq.com');
    const loc = byLoc[tokenLoc[String(init.headers.Authorization).replace('Bearer ', '')]];
    if (u.pathname === '/opportunities/pipelines') return json({ pipelines: loc.pipelines });
    if (u.pathname === '/opportunities/search') return json({ opportunities: loc.opps.filter((o) => o.pipelineId === u.searchParams.get('pipeline_id')), meta: { total: loc.opps.length } });
    if (u.pathname === '/workflows/') {
      assert.equal(u.searchParams.get('locationId'), tokenLoc[String(init.headers.Authorization).replace('Bearer ', '')]);
      return loc.workflowsStatus === 200 ? json({ workflows: loc.workflows }) : json({ message: 'The token is not authorized for this scope.' }, loc.workflowsStatus);
    }
    if (u.pathname === '/contacts/') {
      assert.equal(u.searchParams.get('limit'), '100');
      const after = u.searchParams.get('startAfterId');
      const start = after ? loc.allContacts.findIndex((c) => c.id === after) + 1 : 0;
      const page = loc.allContacts.slice(start, start + 100);
      const last = page[page.length - 1];
      const more = start + 100 < loc.allContacts.length;
      return json({ contacts: page, meta: { total: loc.allContacts.length, startAfterId: more ? last.id : null, startAfter: more ? 1700000000000 + start : null } });
    }
    if (u.pathname.startsWith('/contacts/')) {
      const c = loc.contacts[decodeURIComponent(u.pathname.split('/')[2])];
      return c ? json({ contact: c }) : json({ message: 'not found' }, 404);
    }
    return json({ message: 'unexpected' }, 400);
  };
  return { http, calls, main, realty };
}

let app;
let realFetch;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); realFetch = globalThis.fetch; });
after(async () => { globalThis.fetch = realFetch; await app?.close(); await closePool(); });
beforeEach(resetTables);

async function operator() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'Marcos' });
  await q('UPDATE workspaces SET plan = "internal" WHERE id = ?', [workspaceId]);
  const ids = {};
  for (const d of ['acmeproperty.example', 'acmeroofing.example']) ids[d] = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, d, d])).insertId;
  return { workspaceId, userId, ids };
}
const count = async (t, where = '1=1', args = []) => Number((await one(`SELECT COUNT(*) AS n FROM ${t} WHERE ${where}`, args)).n);
const run = (op, fake, extra = {}) => runGhlImport({ workspaceId: op.workspaceId, actorId: op.userId, allContacts: true, http: fake.http, wait: async () => {}, ...extra });

test('normContact keeps every email and phone GHL returns, in either shape; merge keeps both reads', () => {
  const c = normContact({ id: 'X', email: 'A@Example.com', phone: '+1 555 000 1111', source: 'Zillow', additionalEmails: ['b@example.com', { email: 'C@example.com' }, 'a@example.com', 'junk'], additionalPhones: [{ phone: '+15550001111' }, { value: '+15550002222' }, '+1 (555) 000-2222'] });
  assert.equal(c.email, 'a@example.com');
  assert.deepEqual(c.extraEmails, ['b@example.com', 'c@example.com']);
  assert.deepEqual(c.extraPhones, ['+15550002222'], 'the primary phone and duplicates in another format are dropped');
  assert.equal(c.leadSource, 'Zillow');
  const embedded = normContact({ id: 'X', name: 'Someone', email: 'old@example.com', tags: ['a'] });
  const m = mergeContact(embedded, c);
  assert.equal(m.name, 'Someone');
  assert.equal(m.email, 'a@example.com');
  assert.ok(m.extraEmails.includes('old@example.com'), 'an address seen on either read is kept');
  assert.deepEqual(m.tags, ['a']);
});

test('every contact of both locations, all pages, every email/phone/tag/source; idempotent; GET only', async () => {
  const op = await operator();
  const fake = fakeGhl();
  const realtyP = op.ids['acmeproperty.example'], roofP = op.ids['acmeroofing.example'];

  const dry = await run(op, fake, { dryRun: true });
  assert.equal(await count('crm_contacts'), 0, 'dry run writes nothing');
  assert.equal(await count('crm_workflows'), 0, 'dry run writes no workflow');
  const [rs, ms] = dry.locations.map((l) => l.summary);
  assert.deepEqual([rs.contactsTotal, rs.contactsListed, rs.contactsReportedByGhl, rs.contactsTruncated], [230, 230, 230, false]);
  assert.deepEqual([ms.contactsTotal, ms.contactsWithEmail, ms.contactsWithPhone, ms.contactsWithExtraPhones], [2, 1, 2, 1]);
  assert.equal(rs.contactsWithExtraEmails, 1);
  assert.deepEqual([rs.workflows, rs.workflowsByStatus], [2, { published: 1, draft: 1 }]);
  assert.equal(JSON.stringify(dry).includes('@example.com'), false, 'the report carries counts, never an email');
  assert.equal(JSON.stringify(dry).includes('+1555'), false, 'the report carries counts, never a phone');
  assert.equal(fake.calls.filter((c) => c.url.includes('/contacts/?') && c.url.includes('LOC_REALTY')).length, 3, '230 contacts = 3 pages by cursor');

  await run(op, fake);
  assert.ok(fake.calls.every((c) => c.method === 'GET'), 'GET only');
  assert.ok(fake.calls.every((c) => c.version === '2021-07-28'));
  assert.equal(await count('crm_contacts', 'project_id=?', [realtyP]), 230, 'every realty contact');
  assert.equal(await count('crm_contacts', 'project_id=?', [roofP]), 2, 'every main contact (no deal -> the default project)');
  const r0 = await one('SELECT * FROM crm_contacts WHERE external_id="R0"');
  assert.equal(r0.email, 'r0@example.com');
  assert.deepEqual(JSON.parse(r0.extra_emails), ['r0.work@example.com', 'r0.home@example.com']);
  assert.deepEqual(JSON.parse(r0.extra_phones), ['+1 (555) 999-0000']);
  assert.equal(r0.external_lead_source, 'Zillow', 'the full record (from the contact list) fills what the deal copy lacked');
  const r1 = await one('SELECT * FROM crm_contacts WHERE external_id="R1"');
  assert.equal(r1.email, null, 'email is unique per project');
  assert.deepEqual(JSON.parse(r1.extra_emails), ['r0@example.com'], 'the shared address is kept as an extra email');
  assert.equal(r1.external_lead_source, 'Facebook Lead Ad');
  assert.equal(await count('crm_contacts', 'project_id=? AND phone<>""', [realtyP]), 230, 'every primary phone');
  assert.equal(await count('crm_contact_tags', 'tag="imported"'), 230);
  assert.equal(await count('crm_contact_tags', 'tag="seller"'), 77);
  const m2 = await one('SELECT * FROM crm_contacts WHERE external_id="M2"');
  assert.deepEqual([m2.name, m2.email, m2.phone], ['Acme Property', null, '+15551110003']);
  assert.deepEqual(JSON.parse((await one('SELECT extra_phones FROM crm_contacts WHERE external_id="M1"')).extra_phones), ['+15551110002']);

  // Second run: nothing new, nothing changed.
  const tables = ['crm_contacts', 'crm_contact_tags', 'crm_workflows', 'crm_pipelines', 'crm_opportunities'];
  const before = await Promise.all(tables.map((t) => count(t)));
  const second = await run(op, fake);
  assert.deepEqual(await Promise.all(tables.map((t) => count(t))), before, 'second run: 0 new rows');
  for (const l of second.locations) {
    for (const n of Object.values(l.written.projects)) assert.deepEqual([n.contacts.inserted, n.contacts.updated, n.contacts.linked], [0, 0, 0]);
    for (const n of Object.values(l.workflowsWritten.projects)) assert.deepEqual([n.inserted, n.updated], [0, 0]);
  }

  // A new extra phone in GHL refreshes that contact in place.
  fake.realty.allContacts[5].additionalPhones = ['+15557770000'];
  const third = await run(op, fake);
  assert.equal(third.locations[0].written.projects['acmeproperty.example'].contacts.updated, 1);
  assert.deepEqual(JSON.parse((await one('SELECT extra_phones FROM crm_contacts WHERE external_id="R5"')).extra_phones), ['+15557770000']);
});

test('a contact cursor that repeats a page stops instead of looping', async () => {
  const op = await operator();
  const fake = fakeGhl();
  const inner = fake.http;
  let contactGets = 0;
  const http = async (url, init) => {
    const u = new URL(url);
    if (u.pathname === '/contacts/') { contactGets++; return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ contacts: fake.main.allContacts, meta: { startAfterId: 'M2', startAfter: 1 } }) }; }
    return inner(url, init);
  };
  const r = await runGhlImport({ workspaceId: op.workspaceId, allContacts: true, dryRun: true, http, wait: async () => {}, sources: ghlSources().filter((s) => s.name === 'main') });
  assert.equal(contactGets, 2, 'page 2 had nothing new: stop');
  assert.equal(r.locations[0].summary.contactsTotal, 2);
});

test('workflows: imported as draft shells marked for rebuild, never runnable; upsert by GHL id', async () => {
  const op = await operator();
  const fake = fakeGhl();
  const realtyP = op.ids['acmeproperty.example'], roofP = op.ids['acmeroofing.example'];
  const first = await run(op, fake);
  assert.equal(await count('crm_workflows'), 4);
  assert.equal(await count('crm_workflows', 'project_id=?', [realtyP]), 3, 'realty location + the main workflow named for realty');
  assert.equal(await count('crm_workflows', 'project_id=? AND external_id="WF_M1"', [roofP]), 1);
  assert.equal(first.locations[1].workflowsWritten.projects['acmeroofing.example'].inserted, 1);
  const rows = await q('SELECT * FROM crm_workflows');
  for (const w of rows) {
    assert.equal(w.status, 'draft', 'always imported as a draft, even when published in GHL');
    assert.equal(w.published_version_id, null);
    assert.equal(w.trigger_type, '');
    assert.deepEqual(JSON.parse(w.draft_definition), { trigger: { type: '', filters: {} }, steps: [] });
    assert.equal(w.external_source, 'ghl');
    assert.equal(w.folder, 'GoHighLevel import');
    assert.match(w.import_note, /Steps not available from GHL API — rebuild here/);
    assert.equal(w.import_note, WORKFLOW_NOTE);
  }
  const nurture = rows.find((w) => w.external_id === 'WF_R1');
  assert.deepEqual([nurture.name, nurture.external_status, Number(nurture.external_version)], ['New buyer nurture', 'published', 3]);
  assert.equal(await count('crm_workflow_versions'), 0);

  // It cannot run: publishing an empty shell is refused, manual enrollment is refused, events enroll nobody.
  const scope = { workspaceId: op.workspaceId, projectId: realtyP, userId: op.userId };
  await assert.rejects(wf.publish(scope, { workflow_id: nurture.id }), /trigger/);
  const c = await one('SELECT id FROM crm_contacts WHERE project_id=? LIMIT 1', [realtyP]);
  await assert.rejects(wf.enrollManual(scope, { workflow_id: nurture.id, contact_ids: [c.id] }), /Publish this workflow/);
  await q('INSERT INTO crm_workflow_events (workspace_id, project_id, event_type, contact_id, payload) VALUES (?,?,?,?,?)', [op.workspaceId, realtyP, '', c.id, '{}']);
  await q('INSERT INTO crm_workflow_events (workspace_id, project_id, event_type, contact_id, payload) VALUES (?,?,?,?,?)', [op.workspaceId, realtyP, 'contact_created', c.id, '{}']);
  assert.equal((await wf.dispatch(op.workspaceId)).enrolled, 0);
  assert.equal(await count('crm_workflow_runs'), 0);

  // The UI marks it.
  const owner = createBrowser(app, { cookie: `rh_session=${signSession({ uid: op.userId, wid: op.workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const list = await owner.get(`/crm/workflows?project=${realtyP}`);
  assert.equal(list.statusCode, 200);
  assert.match(list.body, /GHL: published/);
  const detail = await owner.get(`/crm/workflows?project=${realtyP}&w=${nurture.id}`);
  assert.match(detail.body, /Steps not available from GHL API — rebuild here/);

  // Re-import: a GHL rename follows; a local rename is kept; a status change in GHL never changes ours.
  await q('UPDATE crm_workflows SET name="My seller flow" WHERE external_id="WF_R2"');
  fake.realty.workflows[0].name = 'Buyer nurture v2'; fake.realty.workflows[0].status = 'draft'; fake.realty.workflows[0].version = 4;
  fake.realty.workflows[1].name = 'Seller follow up (GHL)';
  const again = await run(op, fake);
  assert.deepEqual(again.locations[0].workflowsWritten.projects['acmeproperty.example'], { inserted: 0, updated: 2, unchanged: 0 });
  const n2 = await one('SELECT * FROM crm_workflows WHERE external_id="WF_R1"');
  assert.deepEqual([n2.id, n2.name, n2.external_status, Number(n2.external_version), n2.status], [nurture.id, 'Buyer nurture v2', 'draft', 4, 'draft']);
  const s2 = await one('SELECT name, external_name FROM crm_workflows WHERE external_id="WF_R2"');
  assert.deepEqual([s2.name, s2.external_name], ['My seller flow', 'Seller follow up (GHL)']);

  // A workflow someone rebuilt and published here keeps its status and steps through a re-import.
  await wf.saveDraft(scope, { workflow_id: nurture.id, definition: { trigger: { type: 'manual' }, steps: [{ id: 's1', type: 'add_contact_tag', config: { tag: 'nurture' } }] } });
  await wf.publish(scope, { workflow_id: nurture.id });
  await run(op, fake);
  const n3 = await one('SELECT status, draft_definition FROM crm_workflows WHERE id=?', [nurture.id]);
  assert.equal(n3.status, 'published');
  assert.equal(JSON.parse(n3.draft_definition).steps.length, 1);
  assert.equal(await count('crm_workflows'), 4);
});

test('a token without workflows.readonly: contacts still import, the reason is reported; workflows can be skipped', async () => {
  const op = await operator();
  const fake = fakeGhl();
  fake.main.workflowsStatus = 403;
  const r = await run(op, fake);
  assert.match(r.locations[1].summary.workflowsError, /GHL 403/);
  assert.equal(r.locations[1].summary.workflows, 0);
  assert.equal(await count('crm_contacts', 'project_id=?', [op.ids['acmeroofing.example']]), 2);
  assert.equal(await count('crm_workflows', 'external_id LIKE "WF_M%"'), 0);
  assert.equal((await fetchWorkflows(ghlSources()[0], { http: fake.http })).workflows.length, 2);

  const before = fake.calls.length;
  const skip = await run(op, fake, { workflows: false });
  assert.equal(fake.calls.slice(before).some((c) => c.url.includes('/workflows/')), false);
  assert.equal(skip.locations[0].summary.workflows, null);
});

test('the owner panel queues contacts + workflows by default and shows the counts', async () => {
  const op = await operator();
  const fake = fakeGhl();
  globalThis.fetch = fake.http;
  try {
    const owner = createBrowser(app, { cookie: `rh_session=${signSession({ uid: op.userId, wid: op.workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
    const url = `/crm/opportunities?format=json&project=${op.ids['acmeroofing.example']}`;
    const page = await owner.get(`/crm/opportunities?project=${op.ids['acmeroofing.example']}`);
    assert.match(page.body, /name="all_contacts" value="1" checked/);
    assert.match(page.body, /name="workflows" value="1" checked/);
    assert.equal((await owner.post(url, { action: 'ghl-import', ghl_form: '1', all_contacts: '1', workflows: '1' })).statusCode, 200);
    const job = await one('SELECT payload FROM jobs WHERE type="crm_ghl_import"');
    const payload = typeof job.payload === 'string' ? JSON.parse(job.payload) : job.payload;
    assert.deepEqual([payload.allContacts, payload.workflows], [true, true]);
    await tick({ budgetMs: 60000 });
    assert.equal((await one('SELECT state FROM jobs WHERE type="crm_ghl_import"')).state, 'done');
    assert.equal(await count('crm_contacts'), 232);
    assert.equal(await count('crm_workflows'), 4);
    const after1 = await owner.get(`/crm/opportunities?project=${op.ids['acmeroofing.example']}`);
    assert.match(after1.body, /realty: 230 contacts read \(GoHighLevel reports 230\)/);
    assert.match(after1.body, /workflows: 2 published 1, draft 1/);
    assert.match(after1.body, /realty &rarr; acmeproperty.example: workflows \+2 new drafts/);
    assert.match(after1.body, /main &rarr; acmeroofing.example: workflows \+1 new drafts/);
    assert.ok(fake.calls.every((c) => c.method === 'GET'));

    // Unticking workflows on the panel skips them.
    await q('DELETE FROM jobs');
    await owner.post(url, { action: 'ghl-import-preview', ghl_form: '1' });
    const p2 = await one('SELECT payload FROM jobs WHERE type="crm_ghl_import"');
    const pl2 = typeof p2.payload === 'string' ? JSON.parse(p2.payload) : p2.payload;
    assert.deepEqual([pl2.allContacts, pl2.workflows, pl2.dryRun], [false, false, true]);
  } finally { globalThis.fetch = realFetch; }
});
