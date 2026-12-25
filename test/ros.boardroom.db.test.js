process.env.ROS_FULL_SUITE = '1';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';
const { seedBook, session } = await import('./books-fixture.js');
const { q, one, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const { createDocument, addLine, finalize } = await import('../src/crm/payments.js');

const url = '/ros/grow/board';
const period = '&from=2026-01-01&to=2026-12-31&basis=accrual';
let app, b, s, project, other, member;
const get = (args = period, pid = project) => b.get(url + '?project=' + pid + '&format=json' + args);
const report = async (...args) => {
  const r = await get(...args);
  assert.equal(r.statusCode, 200, r.body.slice(0, 180));
  return r.json();
};
const record = (overrides = {}) => ({
  project, kind: 'decision', title: 'Add a second crew', lead: 'Pat Chen', due: '2026-12-30',
  note: 'Two quarters of booked work', request_key: randomUUID(), ...overrides,
});
const post = (data, id) => b.post(url + '/items' + (id ? '/' + id : '') + '?project=' + data.project + period, data);

before(async () => {
  await ensureTestDb();
  await resetTables();
  app = await buildApp({ logger: false });
  ({ b, s, projectId: project } = await seedBook(app, 'board-owner@example.com'));
  await setWorkspaceApps(s.workspaceId, APP_KEYS);
  other = (await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [s.workspaceId, 'Other', 'other.example'])).insertId;
  const id = (await q("INSERT INTO users (workspace_id,email,password_hash,name,role,email_verified_at) VALUES (?, 'member@example.com','x','Alex','admin',NOW())", [s.workspaceId])).insertId;
  member = createBrowser(app, { cookie: 'rh_session=' + session(id, s.workspaceId) });
});
after(async () => { await app?.close(); await closePool(); });

test('private board pack uses the existing Books statements, comparisons and live A/R', async () => {
  const v = await report();
  assert.equal(v.period.prior.from, '2025-01-01');
  assert.equal(v.books.current.income, '270000');
  assert.equal(v.books.current.profit, '175000');
  assert.equal(v.books.current.gross, '175000');
  assert.equal(v.books.current.balanced, true);
  assert.equal(v.books.current.ties, true);
  assert.equal(v.books.prior, null, 'coverage starts 2026');
  assert.equal((await report(period.replace('accrual', 'cash'))).books.current.profit, '69340');
  assert.equal(v.sales.current.billed, '212000');
  assert.equal(v.months.length, 12);
  assert.equal(v.months[1].billed, '212000');
  assert.equal(v.months[2].billed, '0');
  assert.equal(v.sales.current.customers, 1);
  assert.equal(v.sales.current.ownerShare, 100);
  assert.equal(v.sales.current.leading[0].share, 100);
  assert.equal(v.receivables.open, '112000');
  const page = await b.get(url + '?project=' + project + period);
  assert.equal(page.statusCode, 200);
  assert.match(page.headers['cache-control'], /no-store/);
  assert.match(page.body, /Board of directors/i);
  assert.match(page.body, /\$1,750\.00/);
  assert.ok(page.body.includes('/books/reports/pack/' + project + '.pdf'));
  assert.ok(page.body.includes('/ros/grow/journey?project=' + project));
  assert.ok(page.body.includes('/ros/grow/licenses?project=' + project));
  assert.match(page.body, /Bob Roe/);
});

test('period filters bound the data and reject ambiguous dates or bases', async () => {
  for (const args of ['&from=2026-01-01', '&from=2026-02-29&to=2026-04-15', '&from=2026-04-02&to=2026-04-01',
    '&from=2000-01-01&to=2030-01-01', '&basis=pretend', '&compare=0', '&to=2026-02-01']) {
    assert.equal((await get(args)).statusCode, 400, args);
  }
  const v = await report('&from=2026-03-01&to=2026-03-31');
  assert.equal(v.period.prior.from, '2026-02-01');
  assert.equal(v.sales.prior.billed, '212000');
  assert.equal(v.sales.current.ownerShare, null);
  assert.equal(v.books.prior.profit, '44340');
  const empty = await report(period, other);
  assert.equal(empty.books.status, 'setup');
  assert.equal(empty.receivables.open, '0');
  assert.deepEqual(empty.sales.current.leading, []);
});

test('board is owner-only, even to a workspace administrator', async () => {
  assert.equal((await member.get(url + '?project=' + project)).statusCode, 403);
  assert.equal((await member.post(url + '/items', record())).statusCode, 403);
  assert.equal((await member.get(url + '/calendar.ics?project=' + project)).statusCode, 403);
  assert.equal((await b.post(url + '/items?project=' + other, record())).statusCode, 404);
  assert.equal((await b.post(url + '/items', { ...record(), project: undefined })).statusCode, 400);
});

test('decision saves once, requires a reason and retains revision history across stale and cross-project saves', async () => {
  const body = record({ title: 'Acquire <equipment>' });
  const first = await post(body);
  assert.equal(first.statusCode, 303, first.body);
  assert.ok(first.headers.location.includes('from=2026-01-01'));
  assert.equal((await post(body)).statusCode, 303);
  assert.equal((await post({ ...body, title: 'Different' })).statusCode, 409);
  let view = await report();
  assert.equal(view.items.length, 1);
  const { id, revision } = view.items[0];
  const change = { project, revision, state: 'approved', note: 'Approved within the capital budget' };
  assert.equal((await post({ ...change, project: other }, id)).statusCode, 404);
  assert.equal((await post({ ...change, note: '' }, id)).statusCode, 400);
  assert.equal((await post({ ...change, state: 'filed' }, id)).statusCode, 400);
  assert.equal((await post(change, id)).statusCode, 303);
  assert.equal((await post(change, id)).statusCode, 409);
  view = await report();
  assert.equal(view.items[0].revision, 2);
  assert.equal(view.items[0].state, 'approved');
  assert.deepEqual(view.items[0].history.map(h => h.note), [body.note, change.note]);
  assert.deepEqual((await report(period, other)).items, []);
  const page = await b.get(url + '?project=' + project);
  assert.match(page.body, /Acquire &lt;equipment&gt;/);
  assert.doesNotMatch(page.body, /Acquire <equipment>/);
});

test('a calendar entry creates exactly one next due date on completion and calendar contains no private notes', async () => {
  const filing = record({ kind: 'filing', title: 'Sales tax, local', repeat: 'monthly', due: '2028-01-31', note: 'Private receipt location' });
  assert.equal((await post(filing)).statusCode, 303);
  const item = (await report()).items.find(i => i.kind === 'filing');
  const close = { project, state: 'filed', note: 'Receipt confirmed', revision: 1 };
  assert.equal((await post(close, item.id)).statusCode, 303);
  assert.equal((await post(close, item.id)).statusCode, 409);
  const items = (await report()).items.filter(i => i.kind === 'filing');
  assert.equal(items.length, 2);
  assert.equal(items.find(i => i.state === 'due').due, '2028-02-29');
  const calendar = await b.get(url + '/calendar.ics?project=' + project);
  assert.equal(calendar.statusCode, 200);
  assert.match(calendar.headers['content-type'], /text\/calendar/);
  assert.match(calendar.body, /DTSTART;VALUE=DATE:20280229/);
  assert.ok(calendar.body.includes('Sales tax\\, local'));
  assert.doesNotMatch(calendar.body, /Private receipt|20280131|Acquire/);
});

test('sale evidence, director seats and minutes follow their own lifecycles', async () => {
  const topic = (await report()).readiness.topics[0].key;
  for (const [kind, state] of [['director', 'retired'], ['meeting', 'recorded'], ['diligence', 'verified']]) {
    const body = record({ kind, topic: kind === 'diligence' ? topic : undefined });
    assert.equal((await post(body)).statusCode, 303);
    const item = (await report()).items.find(i => i.kind === kind);
    assert.equal((await post({ project, state, revision: 1, note: 'Reviewed with counsel on record' }, item.id)).statusCode, 303);
    if (kind === 'diligence') {
      assert.equal((await post({ ...body, request_key: randomUUID() })).statusCode, 409);
      assert.equal((await report()).readiness.verified, 1);
      assert.equal((await post({ project, state: 'review', revision: 2, note: 'Updated terms' }, item.id)).statusCode, 303);
      assert.equal((await report()).readiness.verified, 0);
    }
  }
  for (const input of [{ kind: 'unknown' }, { due: '2027-02-29' }, { kind: 'diligence', topic: 'unknown' },
    { repeat: 'monthly' }, { title: 'A\r\nEND:VEVENT' }, { lead: '' }, { request_key: '' }]) {
    assert.equal((await post(record(input))).statusCode, 400);
  }
});

test('buyer earnings bridge is private, cash basis independent, requires 12 months of coverage and leaves posted records unchanged', async () => {
  const to = '2026-11-30';
  const path = url + '?project=' + project + '&basis=cash&from=2026-11-01&to=' + to;
  const input = { project, interest: '10.00', income_tax: '25', depreciation: '80', owner_pay: '400.11',
    replacement: '425.10', nonrecurring: '30', gains: '90', support: 'Payroll report and sale of truck <verified>' };
  const submit = (changes = {}) => b.post(path + '&format=json', { ...input, ...changes });
  assert.equal((await submit()).statusCode, 409);
  const setStart = start => q('UPDATE books_settings SET backfill_from=? WHERE workspace_id=? AND project_id=?', [start, s.workspaceId, project]);
  await setStart('2025-01-01');
  try {
    const before = await report();
    const result = await submit();
    assert.equal(result.statusCode, 200);
    const { bridge } = result.json();
    assert.equal(bridge.from, '2025-12-01');
    assert.equal(bridge.net, '175000');
    assert.equal(bridge.ebitda, '186500');
    assert.equal(bridge.normalized, '178001');
    for (const bad of [{ support: '' }, { interest: '-5' }, { gains: '1.999' }, { replacement: '1e3' }, { owner_pay: '' }]) {
      assert.equal((await submit(bad)).statusCode, 400);
    }
    assert.equal((await member.post(path, input)).statusCode, 403);
    const html = (await b.post(path, input)).body;
    assert.match(html, /Payroll report and sale of truck &lt;verified&gt;/);
    assert.match(html, /\$1,780\.01/);
    assert.ok(html.includes('/ros/grow/journey?project=' + project + '#deal'));
    assert.deepEqual((await report()).books, before.books);
    assert.doesNotMatch(JSON.stringify(await report()), /sale of truck/);
  } finally { await setStart('2026-01-01'); }
});

test('invoice concentration excludes drafts and non-USD amounts and reports missing coverage', async () => {
  const before = (await report()).sales.current;
  const inv = await createDocument(s, { kind: 'invoice', contact_id: (await one('SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? LIMIT 1', [s.workspaceId, project])).id, issue_date: '2026-06-15' });
  await addLine(s, { document_id: inv.id, description: 'Additional', quantity: '1', unit_price: '900' });
  assert.deepEqual((await report()).sales.current, before);
  await finalize(s, { document_id: inv.id });
  const usd = (await report()).sales.current;
  assert.equal(usd.customers, 2);
  assert.equal(usd.leading[0].share, 70.2);
  await q("UPDATE crm_documents SET currency='CAD' WHERE workspace_id=? AND project_id=? AND id=?", [s.workspaceId, project, inv.id]);
  const current = (await report()).sales.current;
  assert.equal(current.billed, before.billed);
  assert.equal(current.excluded, 1);
});

test('missing Books entitlement conceals all ledger metrics without hiding CRM data', async () => {
  await setWorkspaceApps(s.workspaceId, ['books'], { status: 'canceled' });
  try {
    const v = await report();
    assert.deepEqual(v.books, { status: 'disabled' });
    assert.ok(v.sales.current.customers > 0);
  } finally { await setWorkspaceApps(s.workspaceId, ['books']); }
});

test('enhanced board form returns a scoped location and preserves report settings', async () => {
  const saved = await b.post(url + '/items?format=json&project=' + project + period, record({ title: 'Open new location' }));
  assert.equal(saved.statusCode, 200);
  const location = new URL(saved.json().location, 'https://local.invalid');
  assert.equal(location.pathname, url);
  assert.equal(location.searchParams.get('project'), String(project));
  assert.equal(location.searchParams.get('basis'), 'accrual');
  assert.match(location.hash, /^#board-item-\d+$/);
  assert.match((await b.get(location.pathname + location.search)).body, /Open new location/);
});

test('filing reschedule sets the new anchor day even after a short month', async () => {
  const title = 'Quarterly renewal';
  assert.equal((await post(record({ kind: 'filing', title, repeat: 'quarterly', due: '2027-11-03' }))).statusCode, 303);
  const item = async () => (await report()).items.find(i => i.title === title && i.state === 'due');
  const { id } = await item();
  assert.equal((await post({ project, state: 'due', revision: 1, due: '2027-11-30', note: 'Updated filing calendar' }, id)).statusCode, 303);
  assert.equal((await post({ project, state: 'filed', revision: 2, note: 'Paid and filed' }, id)).statusCode, 303);
  const feb = await item();
  assert.equal(feb.due, '2028-02-29');
  assert.equal((await post({ project, state: 'filed', revision: 1, note: 'Second filing' }, feb.id)).statusCode, 303);
  assert.equal((await item()).due, '2028-05-30');
});

test('decision briefs retain alternatives, guardrails and recorded votes until an outcome is reviewed', async () => {
  const proposal = record({ title:'Management buyout', alternative:'Keep operating', limit:'Pause if cash runway below 6 months',
    metric:'Recurring revenue retained', checkpoint:'2020-01-01' });
  assert.equal((await post({...proposal,limit:''})).statusCode,400);
  assert.equal((await post(proposal)).statusCode,303);
  const item = (await report()).items.find(i=>i.title===proposal.title);
  assert.equal(item.reviewDue,true);
  const vote = {project, revision:1,state:'approved',note:'Advisory vote',votesFor:'3',votesAgainst:'0',abstain:'1'};
  assert.equal((await post({...vote,abstain:'-1'},item.id)).statusCode,400);
  assert.equal((await post(vote,item.id)).statusCode,303);
  const done = {project,revision:2,state:'completed',note:'Checked numbers'};
  assert.equal((await post(done,item.id)).statusCode,400);
  assert.equal((await post({...done,outcome:'Retained 88%'},item.id)).statusCode,303);
  const updated = (await report()).items.find(i=>i.id===item.id);
  assert.equal(updated.reviewDue,false);
  assert.equal(updated.brief.votesFor,3);
  assert.equal(updated.brief.alternative,proposal.alternative);
  assert.equal(updated.history[0].brief.outcome,undefined);
  assert.match((await b.get(url+'?project='+project)).body,/Retained 88%/);
});

test('today’s operating risks inform a draft board motion without copying worker details or writing on GET',async()=>{
  const heading='Confirm qualified coverage before assigning work';
  const address=url+'?project='+project+period;
  await q("INSERT INTO field_workers(workspace_id,project_id,name) VALUES (?,?,'Protected Roster Name')",[s.workspaceId,project]);
  const before=(await report()).items.length;
  const prepared=await b.get(address+'&agenda=skills');
  assert.equal(prepared.statusCode,200);
  assert.ok(prepared.body.includes('Operating risks today'));
  assert.ok(prepared.body.includes('1 unassessed'));
  assert.ok(prepared.body.includes('agenda=fleet'));
  assert.ok(prepared.body.includes('agenda=supply'));
  assert.ok(prepared.body.includes('value="'+heading+'"'));
  assert.doesNotMatch(prepared.body,/Protected Roster Name/);
  assert.equal((await report()).items.length,before);
  const sibling=await b.get(url+'?project='+other+'&agenda=skills');
  assert.doesNotMatch(sibling.body,/1 unassessed/);
  const bad=await b.get(address+'&agenda=outside-title');
  assert.doesNotMatch(bad.body,/value="outside-title"/);
  assert.equal((await member.get(address+'&agenda=skills')).statusCode,403);
});
