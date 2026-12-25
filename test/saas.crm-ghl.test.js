// GoHighLevel -> CRM importer (src/crm/ghl-import.js, job crm_ghl_import, CRM > Pipelines owner button).
// A fake GoHighLevel answers over a stubbed fetch; any non-GET request fails the test (the importer is
// read-only toward GHL). Covers: every status, pagination by cursor, linked-contact fetch, brand routing,
// idempotency (second run adds nothing), updates, linking to an existing native contact, dry run, roles.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.GHL_PIT = 'test-main-token';
process.env.GHL_LOCATION_ID = 'LOC_MAIN';
process.env.GHL_PIT_REALTY = 'test-realty-token';
process.env.GHL_LOCATION_ID_REALTY = 'LOC_REALTY';
process.env.GHL_PIT_WSG = 'test-wsg-token';
process.env.GHL_LOCATION_ID_WSG = 'LOC_WSG';

const { dbAvailable, resetTables, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { runGhlImport, ghlSources, ghlGet, fetchLocation, summarize } = await import('../src/crm/ghl-import.js');
const { tick } = await import('../src/jobs.js');

// ---------- fake GoHighLevel ----------
function fakeGhl() {
  const calls = [];
  const realty = {
    pipelines: [{ id: 'P_R', name: 'Buyers', stages: [{ id: 'S_R1', name: 'New', position: 0 }, { id: 'S_R2', name: 'Showing', position: 1 }] }],
    opps: [
      { id: 'O_R1', name: 'Smith buyer', status: 'open', monetaryValue: 350000, pipelineId: 'P_R', pipelineStageId: 'S_R1', contactId: 'C_R1', contact: { id: 'C_R1', name: 'Buyer One', email: 'buyer1@example.com', phone: '+15550001', tags: ['Buyer'] } },
      { id: 'O_R2', name: 'Jones listing', status: 'won', monetaryValue: 12000.5, pipelineId: 'P_R', pipelineStageId: 'S_R2', contactId: 'C_R2', contact: { id: 'C_R2' } }, // embedded without identity -> GET /contacts/C_R2
    ],
    contacts: { C_R2: { id: 'C_R2', firstName: 'Seller', lastName: 'Two', email: 'seller2@example.com' } },
    allContacts: [],
  };
  const main = {
    pipelines: [
      { id: 'P_M1', name: 'Roof Leads', stages: [{ id: 'S_M1', name: 'Inspection', position: 0 }, { id: 'S_M2', name: 'Proposal', position: 1 }] },
      { id: 'P_M2', name: 'Marketing Pipeline', stages: [{ id: 'S_M3', name: 'Lead', position: 0 }] },
      { id: 'P_M3', name: 'Realty referrals', stages: [{ id: 'S_M4', name: 'New', position: 0 }] },
    ],
    opps: [],
    contacts: {},
    allContacts: [{ id: 'C_LONE', firstName: 'No', lastName: 'Deal', email: 'nodeal@example.com' }],
  };
  // 150 roof deals across all four statuses: two pages, the second reached by the startAfter cursor.
  const statuses = ['open', 'won', 'lost', 'abandoned'];
  for (let i = 0; i < 150; i++) main.opps.push({ id: `O_M${i}`, name: `Roof job ${i}`, status: statuses[i % 4], monetaryValue: 1000 + i, pipelineId: 'P_M1', pipelineStageId: i === 7 ? 'S_GONE' : (i % 2 ? 'S_M2' : 'S_M1'), contactId: `C_M${i % 120}`, contact: { id: `C_M${i % 120}`, name: `Owner ${i % 120}`, email: `owner${i % 120}@example.com`, phone: '', tags: [] } });
  main.opps.push({ id: 'O_REF', name: 'Referral', status: 'open', monetaryValue: 0, pipelineId: 'P_M3', pipelineStageId: 'S_M4', contactId: 'C_REF', contact: { id: 'C_REF', name: 'Referral Person', email: 'ref@example.com' } });
  main.opps.push({ id: 'O_NOCONTACT', name: 'Orphan', status: 'open', monetaryValue: 5, pipelineId: 'P_M2', pipelineStageId: 'S_M3', contactId: 'C_404' });
  // Legacy Services Group: empty unless a test fills it, so the realty/main counts above stay exact.
  const wsg = { pipelines: [], opps: [], contacts: {}, allContacts: [], workflows: null };
  const byLoc = { LOC_REALTY: realty, LOC_MAIN: main, LOC_WSG: wsg };
  const tokenLoc = { 'test-realty-token': 'LOC_REALTY', 'test-main-token': 'LOC_MAIN', 'test-wsg-token': 'LOC_WSG' };
  const json = (body, status = 200) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => body });
  const http = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET' });
    if ((init.method || 'GET') !== 'GET' || init.body) throw new Error(`non-GET request to GHL: ${init.method}`);
    const u = new URL(url);
    const loc = byLoc[tokenLoc[String(init.headers.Authorization).replace('Bearer ', '')]];
    if (u.pathname === '/opportunities/pipelines') return json({ pipelines: loc.pipelines });
    if (u.pathname === '/opportunities/search') {
      assert.equal(u.searchParams.get('status'), 'all');
      const list = loc.opps.filter((o) => o.pipelineId === u.searchParams.get('pipeline_id'));
      const after = u.searchParams.get('startAfterId');
      const start = after ? list.findIndex((o) => o.id === after) + 1 : 0;
      const page = list.slice(start, start + 100);
      const last = page[page.length - 1];
      return json({ opportunities: page, meta: { total: list.length, startAfterId: page.length === 100 ? last.id : null, startAfter: page.length === 100 ? 1 : null } });
    }
    if (u.pathname.startsWith('/contacts/') && u.pathname.length > '/contacts/'.length) {
      const c = loc.contacts[decodeURIComponent(u.pathname.split('/')[2])];
      return c ? json({ contact: c }) : json({ message: 'not found' }, 404);
    }
    if (u.pathname === '/contacts/') {
      // Cursor paging like GHL: 100 per page, startAfterId = the last id of the page.
      const after = u.searchParams.get('startAfterId');
      const start = after ? loc.allContacts.findIndex((c) => c.id === after) + 1 : 0;
      const page = loc.allContacts.slice(start, start + 100);
      const more = start + page.length < loc.allContacts.length;
      return json({ contacts: page, meta: { total: loc.allContacts.length, startAfterId: more ? page[page.length - 1].id : null, startAfter: more ? 1 : null } });
    }
    if (u.pathname === '/workflows/' && loc.workflows) return json({ workflows: loc.workflows });
    return json({ message: 'unexpected' }, 400);
  };
  return { http, calls, main, realty, wsg };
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
  for (const d of ['acmeproperty.example', 'acmeroofing.example', 'acmerepair.example']) ids[d] = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, d, d])).insertId;
  return { workspaceId, userId, ids };
}
const count = async (t, where = '1=1', args = []) => Number((await one(`SELECT COUNT(*) AS n FROM ${t} WHERE ${where}`, args)).n);

test('sources come from the four env vars; ghlGet refuses anything but GET', async () => {
  assert.deepEqual(ghlSources().map((s) => [s.name, s.locationId]), [['realty', 'LOC_REALTY'], ['main', 'LOC_MAIN'], ['wsg', 'LOC_WSG']]);
  const w = ghlSources().find((s) => s.name === 'wsg');
  assert.deepEqual([w.domain, w.tag], ['acmeroofing.example', 'wsg']);
  assert.equal(ghlSources({ pitWsg: 'x', locationIdWsg: '' }).length, 0, 'wsg needs both its token and its location id');
  await assert.rejects(ghlGet(ghlSources()[0], '/contacts/', { method: 'POST', http: async () => { throw new Error('must not be called'); } }), /read-only/);
});

test('import: every status, cursor paging, brand routing, linked contacts; second run adds nothing', async () => {
  const op = await operator();
  const fake = fakeGhl();
  // A contact already in the native CRM (lead form) with the same email is linked, not duplicated.
  await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, source) VALUES (?,?,?,?,?)', [op.workspaceId, op.ids['acmeroofing.example'], 'Form Lead', 'owner5@example.com', 'form']);

  const dry = await runGhlImport({ workspaceId: op.workspaceId, dryRun: true, http: fake.http, wait: async () => {} });
  assert.equal(await count('crm_opportunities'), 0, 'dry run writes nothing');
  const [r, m] = dry.locations.map((l) => l.summary);
  assert.deepEqual([r.deals, r.byStatus], [2, { open: 1, won: 1, lost: 0, abandoned: 0 }]);
  assert.deepEqual([m.deals, m.byStatus.open, m.byStatus.won, m.byStatus.lost, m.byStatus.abandoned], [152, 40, 38, 37, 37]);
  assert.equal(m.totalValue, Array.from({ length: 150 }, (_, i) => 1000 + i).reduce((a, b) => a + b, 0) + 5);
  assert.deepEqual(m.dealsByProject, { 'acmeroofing.example': 151, 'acmeproperty.example': 1 });
  assert.equal(JSON.stringify(dry).includes('@example.com'), false, 'the report carries counts, never an email');

  const first = await runGhlImport({ workspaceId: op.workspaceId, http: fake.http, wait: async () => {} });
  assert.ok(fake.calls.every((c) => c.method === 'GET'), 'GET only');
  const roof = op.ids['acmeroofing.example'], realty = op.ids['acmeproperty.example'];
  assert.equal(await count('crm_opportunities', 'project_id=?', [roof]), 150, 'the orphan deal without a contact is skipped');
  assert.equal(await count('crm_opportunities', 'project_id=?', [realty]), 3, 'realty location + the main "Realty referrals" pipeline');
  assert.equal(await count('crm_opportunities', 'status="abandoned"'), 37);
  assert.equal(await count('crm_contacts', 'project_id=?', [roof]), 120, '120 distinct owners, one of them the linked form lead');
  assert.equal(await count('crm_contacts', 'project_id=? AND email="owner5@example.com"', [roof]), 1);
  assert.equal((await one('SELECT source, external_id FROM crm_contacts WHERE email="owner5@example.com"')).external_id, 'C_M5');
  assert.equal((await one('SELECT name FROM crm_contacts WHERE external_id="C_R2"')).name, 'Seller Two', 'fetched with GET /contacts/:id');
  assert.equal(Number((await one('SELECT amount_cents FROM crm_opportunities WHERE external_id="O_R2"')).amount_cents), 1200050);
  assert.equal(await count('crm_stages', 'name="Unknown GHL stage"'), 1, 'a deal on a deleted GHL stage lands in a visible holding stage');
  assert.equal(await count('crm_pipelines', 'external_source="ghl"'), 4);
  assert.equal(await count('crm_contact_tags', 'tag="buyer"'), 1);
  const roofCounts = first.locations[1].written.projects['acmeroofing.example'];
  assert.equal(roofCounts.deals.inserted, 150);
  assert.equal(roofCounts.contacts.linked, 1);
  assert.equal(roofCounts.dealsWithoutContact, 1);

  const tables = ['crm_pipelines', 'crm_stages', 'crm_opportunities', 'crm_contacts', 'crm_contact_tags'];
  const before = await Promise.all(tables.map((t) => count(t)));
  const second = await runGhlImport({ workspaceId: op.workspaceId, http: fake.http, wait: async () => {} });
  assert.deepEqual(await Promise.all(tables.map((t) => count(t))), before, 'second run: 0 new rows');
  for (const l of second.locations) for (const n of Object.values(l.written.projects)) {
    assert.equal(n.deals.inserted + n.contacts.inserted + n.pipelines.inserted + n.stages.inserted + n.contacts.linked, 0);
    assert.equal(n.deals.updated + n.contacts.updated, 0);
  }

  // A deal that changes in GHL is refreshed in place.
  fake.main.opps[0].status = 'won'; fake.main.opps[0].monetaryValue = 99;
  const third = await runGhlImport({ workspaceId: op.workspaceId, http: fake.http, wait: async () => {} });
  assert.equal(third.locations[1].written.projects['acmeroofing.example'].deals.updated, 1);
  const o = await one('SELECT status, amount_cents FROM crm_opportunities WHERE external_id="O_M0"');
  assert.deepEqual([o.status, Number(o.amount_cents)], ['won', 9900]);

  // Contacts without a deal only with allContacts; they go to the location's default project.
  await runGhlImport({ workspaceId: op.workspaceId, allContacts: true, http: fake.http, wait: async () => {} });
  assert.equal(await count('crm_contacts', 'external_id="C_LONE" AND project_id=?', [roof]), 1);
});

test('owner button queues one job; the worker runs it; members and non-internal workspaces are refused', async () => {
  const op = await operator();
  const fake = fakeGhl();
  globalThis.fetch = fake.http;
  try {
    const owner = createBrowser(app, { cookie: `rh_session=${signSession({ uid: op.userId, wid: op.workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
    const url = `/crm/opportunities?format=json&project=${op.ids['acmeroofing.example']}`;
    const page = await owner.get(url);
    assert.equal(page.statusCode, 200);
    assert.ok(page.json().extra.ghl, 'owner of the internal workspace sees the import panel');
    const html = await owner.get(`/crm/opportunities?project=${op.ids['acmeroofing.example']}`);
    assert.match(html.body, /Import from GoHighLevel/);
    for (let i = 0; i < 2; i++) assert.equal((await owner.post(url, { action: 'ghl-import' })).statusCode, 200);
    assert.equal(await count('jobs', 'type="crm_ghl_import" AND state="queued"'), 1, 'a double click queues one import');
    await tick({ budgetMs: 60000 });
    const job = await one('SELECT state, result FROM jobs WHERE type="crm_ghl_import"');
    assert.equal(job.state, 'done');
    assert.equal(await count('crm_opportunities'), 153);
    assert.match((await owner.get(`/crm/opportunities?project=${op.ids['acmeroofing.example']}`)).body, /Last run #\d+: <strong>done/);

    const r = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [op.workspaceId, 'member@example.com', hashPassword('longenough123'), 'member']);
    const memberB = createBrowser(app, { cookie: `rh_session=${signSession({ uid: r.insertId, wid: op.workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
    assert.equal((await memberB.post(url, { action: 'ghl-import' })).statusCode, 403);
    assert.equal((await memberB.get(url)).json().extra.ghl, null);

    const other = await createWorkspaceWithOwner({ plan: 'pro', email: 'customer@example.com', password: 'longenough123', workspaceName: 'Customer' });
    const op2 = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [other.workspaceId, 'c', 'customer.example'])).insertId;
    const cust = createBrowser(app, { cookie: `rh_session=${signSession({ uid: other.userId, wid: other.workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
    assert.equal((await cust.post(`/crm/opportunities?format=json&project=${op2}`, { action: 'ghl-import' })).statusCode, 403, 'operator GHL credentials never serve a customer workspace');
    assert.ok(fake.calls.every((c) => c.method === 'GET'));
  } finally { globalThis.fetch = realFetch; }
});

test('wsg source: every pipeline, contact and workflow -> acmeroofing.example, contacts tagged wsg, workflows stay drafts, GET only', async () => {
  const op = await operator();
  const fake = fakeGhl();
  // A pipeline whose name would route to Realty on the main location still lands on Acme Roofing.
  fake.wsg.pipelines = [{ id: 'P_W1', name: 'WSG Roofing', stages: [{ id: 'S_W1', name: 'New', position: 0 }] }, { id: 'P_W2', name: 'Realty referrals', stages: [{ id: 'S_W2', name: 'New', position: 0 }] }];
  fake.wsg.opps = [
    { id: 'O_W1', name: 'WSG roof', status: 'open', monetaryValue: 900, pipelineId: 'P_W1', pipelineStageId: 'S_W1', contactId: 'C_W1', contact: { id: 'C_W1', name: 'Wsg One', email: 'wsg1@example.com', tags: ['Storm'] } },
    { id: 'O_W2', name: 'WSG referral', status: 'won', monetaryValue: 10, pipelineId: 'P_W2', pipelineStageId: 'S_W2', contactId: 'C_W2', contact: { id: 'C_W2', name: 'Wsg Two', email: 'wsg2@example.com' } },
  ];
  fake.wsg.allContacts = [{ id: 'C_W1', name: 'Wsg One', email: 'wsg1@example.com', tags: ['Storm'] }, { id: 'C_W3', firstName: 'Wsg', lastName: 'Three', email: 'wsg3@example.com' }];
  fake.wsg.workflows = [{ id: 'WF_W1', name: 'WSG Realty nurture', status: 'published', version: 3 }, { id: 'WF_W2', name: 'WSG review ask', status: 'draft', version: 1 }];

  const report = await runGhlImport({ workspaceId: op.workspaceId, allContacts: true, http: fake.http, wait: async () => {} });
  const roof = op.ids['acmeroofing.example'];
  const w = report.locations.find((l) => l.summary.location === 'wsg');
  assert.deepEqual(w.summary.dealsByProject, { 'acmeroofing.example': 2 });
  assert.ok(w.summary.pipelines.every((p) => p.project === 'acmeroofing.example'));
  assert.deepEqual(Object.keys(w.written.projects), ['acmeroofing.example']);
  assert.deepEqual(Object.keys(w.workflowsWritten.projects), ['acmeroofing.example']);

  assert.equal(await count('crm_opportunities', 'external_id IN ("O_W1","O_W2") AND project_id=?', [roof]), 2);
  assert.equal(await count('crm_contacts', 'external_id IN ("C_W1","C_W2","C_W3") AND project_id=?', [roof]), 3, 'deal contacts and the contact with no deal');
  assert.equal(await count('crm_pipelines', 'external_id IN ("P_W1","P_W2") AND project_id=?', [roof]), 2);
  // The WSG tag: every wsg contact carries it, no realty/main contact does; the contact's own GHL tags are kept.
  const tagged = await q('SELECT c.external_id FROM crm_contact_tags t JOIN crm_contacts c ON c.id=t.contact_id WHERE t.tag="wsg" ORDER BY c.external_id');
  assert.deepEqual(tagged.map((r) => r.external_id), ['C_W1', 'C_W2', 'C_W3']);
  assert.equal(await count('crm_contact_tags t JOIN crm_contacts c ON c.id=t.contact_id', 'c.external_id="C_W1" AND t.tag="storm"'), 1);
  // Filterable from the CRM's own contact list (the filter lowercases "WSG").
  const owner = createBrowser(app, { cookie: `rh_session=${signSession({ uid: op.userId, wid: op.workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const list = await owner.get(`/crm/contacts?format=json&project=${roof}&tag=WSG`);
  assert.equal(list.statusCode, 200);
  assert.deepEqual(list.json().extra.contacts.map((c) => c.email).sort(), ['wsg1@example.com', 'wsg2@example.com', 'wsg3@example.com']);

  // Workflows: drafts, never published, no trigger, no steps -- even one that is published in GHL.
  const wfs = await q('SELECT status, published_version_id, trigger_type, draft_definition, external_status FROM crm_workflows WHERE external_id IN ("WF_W1","WF_W2") AND project_id=? ORDER BY external_id', [roof]);
  assert.equal(wfs.length, 2);
  for (const r of wfs) {
    assert.equal(r.status, 'draft');
    assert.equal(r.published_version_id, null);
    assert.equal(r.trigger_type, '');
    assert.deepEqual((typeof r.draft_definition === 'string' ? JSON.parse(r.draft_definition) : r.draft_definition).steps, []);
  }
  assert.equal(wfs[0].external_status, 'published', 'the GHL status is recorded, not applied');
  assert.equal(await count('crm_workflow_versions'), 0, 'nothing published');

  assert.ok(fake.calls.length > 0 && fake.calls.every((c) => c.method === 'GET'), 'GET only');
  assert.ok(fake.calls.some((c) => c.url.includes('LOC_WSG')), 'the wsg location was read');
  assert.equal(JSON.stringify(report).includes('@example.com'), false, 'counts only');

  // Idempotent: a second run adds no rows and no second tag.
  const tables = ['crm_opportunities', 'crm_contacts', 'crm_contact_tags', 'crm_workflows'];
  const before = await Promise.all(tables.map((t) => count(t)));
  await runGhlImport({ workspaceId: op.workspaceId, allContacts: true, http: fake.http, wait: async () => {} });
  assert.deepEqual(await Promise.all(tables.map((t) => count(t))), before);
});

test('wsg location size: 5,119 contacts page through by cursor (52 GETs) under the MAX_PAGES guard', async () => {
  const fake = fakeGhl();
  for (let i = 0; i < 5119; i++) fake.wsg.allContacts.push({ id: `C_BIG${i}`, name: `Person ${i}` });
  const source = ghlSources().find((s) => s.name === 'wsg');
  const data = await fetchLocation(source, { http: fake.http, wait: async () => {}, allContacts: true });
  assert.equal(data.contactList.pages, 52);
  assert.equal(data.contactList.listed, 5119);
  assert.equal(data.contactList.truncated, false);
  assert.equal(data.unlinked.length, 5119);
  assert.ok([...data.contacts.values()].every((c) => c.tags.includes('wsg')));
  const s = summarize(source, data);
  assert.deepEqual([s.contactsListed, s.contactsReportedByGhl, s.contactsTruncated], [5119, 5119, false]);
  assert.ok(fake.calls.every((c) => c.method === 'GET'));
});
