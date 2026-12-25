// test/field.lines.test.js — the Costing / A/P / A/R / bid tabs and the CRM Won hook.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const field = await import('../src/field/store.js');

before(() => assert.ok(ok, 'test database must be available'));
after(closePool);
beforeEach(resetTables);
async function scopeFor(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return { workspaceId, projectId: p.insertId, userId };
}

test('a typed Repair Price replaces a picked bid; the same amount and a blank do not', async () => {
  const s = await scopeFor('price-override@example.com');
  const proposals = await import('../src/field/proposals.js');
  const comm = await import('../src/field/budget-commissions.js');
  const job = await field.createJobTx(s, { customer_name: 'Ross', price: '8,500' });
  await field.moveJob(s, { job_id: job.id, status: 'Sold', expected_status: 'Needs Bid' });
  const bid = await field.addBid(s, { job_id: job.id, label: 'Option 2 - reroof', amount: '8,500' });
  await field.pickBid(s, { bid_id: bid.id });
  let rec = await field.readJob(s, job.id);
  assert.equal(rec.totals.money.price_source, 'bid');
  assert.equal(rec.totals.money.price_cents, 850000);

  const beforeRev = Number(rec.job.revision);
  const same = await field.updateJob(s, { job_id: job.id, revision: rec.job.revision, price: '8500' });
  assert.equal(Number(same.revision), beforeRev, 'saving the picked amount changes nothing');
  rec = await field.readJob(s, job.id);
  assert.equal(rec.totals.money.price_source, 'bid');
  assert.equal(Number(rec.bids.find(b => b.label.startsWith('Option 2')).picked), 1);

  await field.updateJob(s, { job_id: job.id, revision: rec.job.revision, price: '9,200.00' });
  rec = await field.readJob(s, job.id);
  assert.equal(Number(rec.job.price_cents), 920000);
  assert.equal(rec.totals.money.price_source, 'job');
  assert.equal(rec.totals.money.price_cents, 920000);
  assert.equal(rec.totals.money.gross_profit_cents, 920000);
  assert.equal(rec.totals.money.outstanding_cents, 920000);
  assert.equal(rec.totals.money.contract_cents, 920000);
  assert.ok(rec.bids.every(b => Number(b.picked) === 0));
  const line = rec.log.find(l => /Repair Price: \$8,500\.00 → \$9,200\.00/.test(l.said));
  assert.ok(line, rec.log.map(l => l.said).join('\n'));
  assert.match(line.said, /Bid option "Option 2 - reroof" \(\$8,500\.00\) is no longer the price; the Repair Price is/);
  const profit = (await field.jobProfit(s, {})).rows.find(r => Number(r.id) === Number(job.id));
  assert.equal(profit.price_source, 'job');
  assert.equal(profit.price_cents, 920000);
  assert.equal(profit.gross_profit_cents, 920000);
  assert.equal((await proposals.contractValueForJob(s, job.id)).original_cents, 920000);
  assert.equal(await comm.basisForJob(s, job.id, 'revenue'), 920000);

  const again = await field.addBid(s, { job_id: job.id, label: 'Option 3', amount: '10000' });
  await field.pickBid(s, { bid_id: again.id });
  rec = await field.readJob(s, job.id);
  assert.equal(rec.totals.money.price_source, 'bid');
  assert.equal(rec.totals.money.price_cents, 1000000);
  await field.updateJob(s, { job_id: job.id, revision: rec.job.revision, crew: 'Crew B' });
  rec = await field.readJob(s, job.id);
  assert.equal(rec.totals.money.price_source, 'bid', 'an edit that does not send a price leaves the pick');
  assert.equal(rec.totals.money.price_cents, 1000000);

  // The old bug: Repair Price was stored, the pick was left, and the page still showed the bid.
  await q('UPDATE field_jobs SET price_cents=? WHERE id=?', [920000, job.id]);
  rec = await field.readJob(s, job.id);
  assert.equal(rec.totals.money.price_source, 'bid');
  const rev = (await one('SELECT revision FROM field_jobs WHERE id=?', [job.id])).revision;
  await field.updateJob(s, { job_id: job.id, revision: rev, price: '9200' });
  rec = await field.readJob(s, job.id);
  assert.equal(rec.totals.money.price_source, 'job');
  assert.equal(rec.totals.money.price_cents, 920000);
  assert.ok(rec.log.some(l => /Bid option "Option 3" \(\$10,000\.00\) is no longer the price/.test(l.said)));

  await field.pickBid(s, { bid_id: again.id });
  rec = await field.readJob(s, job.id);
  await field.updateJob(s, { job_id: job.id, revision: rec.job.revision, price: '' });
  rec = await field.readJob(s, job.id);
  assert.equal(rec.job.price_cents, null);
  assert.equal(rec.totals.money.price_source, 'bid', 'clearing Repair Price leaves the picked option as the price');
  assert.equal(rec.totals.money.price_cents, 1000000);
  assert.equal(Number(rec.bids.find(b => Number(b.id) === Number(again.id)).picked), 1);
});

test('bid options: the picked option sets the job price', async () => {
  const s = await scopeFor('a@example.com');
  const job = await field.createJobTx(s, { customer_name: 'Ross' });
  await field.addBid(s, { job_id: job.id, label: 'Option 1 - repair', amount: '1,850' });
  const two = await field.addBid(s, { job_id: job.id, label: 'Option 2 - reroof', amount: '9,800' });
  const picked = await field.pickBid(s, { bid_id: two.id });
  assert.equal(picked.price_cents, 980000);
  const rec = await field.readJob(s, job.id);
  assert.equal(Number(rec.job.price_cents), 980000);
  assert.deepEqual(rec.bids.map(b => Number(b.picked)).sort(), [0, 1]);
  assert.match(rec.log[0].said, /Customer picked "Option 2 - reroof"/);
  await assert.rejects(field.addBid(s, { job_id: job.id, label: 'No amount' }), /Amount is required/);
});

test('costing, payables and receivables roll up into job totals', async () => {
  const s = await scopeFor('a@example.com');
  const job = await field.createJobTx(s, { customer_name: 'Quillfeather', price: '1250' });
  await field.addCost(s, { job_id: job.id, materials: '310.40', sub_labor: '400', materials_text: '2 sq shingles' });
  await field.addCost(s, { job_id: job.id, revenue: '1,250' });
  await field.addAp(s, { job_id: job.id, supplier: 'ABC Supply', amount: '310.40', invoice_no: 'INV-9' });
  await field.addAr(s, { job_id: job.id, amount: '1250', paid: '500' });
  const rec = await field.readJob(s, job.id);
  const { money, ...lineSums } = rec.totals;
  assert.deepEqual(lineSums, { revenue: 125000, spent: 71040, gross_profit: 53960, billed: 125000, balance_due: 75000 });
  // BUG-010: the Job page money is the Job Profit calculation: costing + A/P is the total cost, A/R paid is received.
  assert.deepEqual([money.costs_cents, money.ap_cents, money.total_cost_cents, money.received_cents, money.billed_cents], [71040, 31040, 102080, 50000, 125000]);
  assert.equal(money.gross_profit_cents, money.price_cents - 102080);
  assert.deepEqual(rec.log.slice(0, 4).map(l => l.kind).sort(), ['cost', 'payment', 'update_job', 'update_job'].sort());
  assert.ok(rec.log.some(l => l.kind === 'payment' && /Actual Revenue \$1,250\.00/.test(l.said)));
  await assert.rejects(field.addCost(s, { job_id: job.id }), /at least one amount/);
  await assert.rejects(field.addAp(s, { job_id: job.id, amount: '5' }), /Supplier is required/);
  const ap = rec.ap[0];
  await field.removeLine(s, { line: 'ap', id: ap.id });
  assert.equal((await field.readJob(s, job.id)).ap.length, 0);
  await assert.rejects(field.removeLine(s, { line: 'jobs', id: 1 }), /Unknown line/);
});

test('a note with a next action lands in the Job Log', async () => {
  const s = await scopeFor('a@example.com');
  const job = await field.createJobTx(s, { customer_name: 'Lee' });
  await field.addNote(s, { job_id: job.id, said: 'Customer wants gutters quoted too', next_action: 'Send gutter bid Friday' });
  const log = (await field.readJob(s, job.id)).log[0];
  assert.equal(log.kind, 'note'); assert.equal(log.next_action, 'Send gutter bid Friday');
});

test('a deal moved to Won creates exactly one job, even if it is moved back and won again', async () => {
  const s = await scopeFor('a@example.com');
  await crm.ensurePipeline(s);
  const board = await crm.readPipeline(s, {});
  const open = board.stages.find(x => x.kind === 'open'); const won = board.stages.find(x => x.kind === 'won');
  const contact = await crm.createContactTx(s, { name: 'Dana Ross' });
  const deal = await crm.createOpportunityTx(s, { contact_id: contact.id, stage_id: open.id, title: 'Ross reroof', amount_cents: 980000 });
  await crm.moveOpportunity(s, { opportunity_id: deal.id, stage_id: won.id, expected_stage_id: open.id });
  await crm.moveOpportunity(s, { opportunity_id: deal.id, stage_id: open.id, expected_stage_id: won.id });
  await crm.moveOpportunity(s, { opportunity_id: deal.id, stage_id: won.id, expected_stage_id: open.id });
  const jobs = await q('SELECT * FROM field_jobs WHERE opportunity_id=?', [deal.id]);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].status, 'Sold');
  assert.equal(Number(jobs[0].price_cents), 980000);
  assert.equal(jobs[0].contact_id, contact.id);
  const zero = await crm.createOpportunityTx(s, { contact_id: contact.id, stage_id: open.id, title: 'No amount yet' });
  await crm.moveOpportunity(s, { opportunity_id: zero.id, stage_id: won.id, expected_stage_id: open.id });
  assert.equal((await q('SELECT price_cents FROM field_jobs WHERE opportunity_id=?', [zero.id]))[0].price_cents, null, 'a $0 deal leaves the price blank, never $0');
});

test('customers list job counts and lifetime received', async () => {
  const s = await scopeFor('a@example.com');
  const a = await field.createJobTx(s, { customer_name: 'Tom Quillfeather', price: '1000', date_received: '2026-06-18' });
  await field.createJobTx(s, { customer_name: 'Tom Quillfeather', price: '500', date_received: '2026-07-20' });
  await field.moveJob(s, { job_id: a.id, status: 'Paid', expected_status: 'Needs Bid' });
  const [c] = await field.listCustomers(s, { search: 'Quillfeather' });
  assert.equal(Number(c.jobs), 2);
  assert.equal(c.paid_cents, 0, 'a Paid job with a price but no receivable has received nothing recorded');
  assert.equal(c.billed_cents, 0);
  assert.equal(c.lifetime_cents, undefined, 'lifetime_cents is gone');
  assert.equal(field.fmtDate(c.first_job), '2026-06-18');
  assert.equal(field.fmtDate(c.last_job), '2026-07-20');
});

test('customer Received is SUM(paid) and Billed is SUM(amount) over live jobs, jobs not multiplied by AR rows', async () => {
  const s = await scopeFor('a@example.com');
  const other = await scopeFor('b@example.com');
  const j1 = await field.createJobTx(s, { customer_name: 'Wren Alderwood', price: '1000', date_received: '2026-05-01' });
  const j2 = await field.createJobTx(s, { customer_name: 'Wren Alderwood', price: '500', date_received: '2026-06-01' });
  const gone = await field.createJobTx(s, { customer_name: 'Wren Alderwood', price: '999', date_received: '2026-04-01' });
  await field.addAr(s, { job_id: j1.id, amount: '1000.00', paid: '600.00', invoice_no: 'A-1' });
  await field.addAr(s, { job_id: j1.id, amount: '500.00', paid: '0', invoice_no: 'A-2' });
  await field.addAr(s, { job_id: j2.id, amount: '250.00', paid: '25.50' });
  await field.addAr(s, { job_id: gone.id, amount: '700.00', paid: '700.00' });
  await assert.rejects(field.archiveJob(s, { job_id: gone.id }), e => e.statusCode === 409 && e.code === 'cannot_trash_paid_job');
  assert.equal((await one('SELECT archived_at FROM field_jobs WHERE workspace_id=? AND project_id=? AND id=?', [s.workspaceId, s.projectId, gone.id])).archived_at, null);
  // Reproduce a legacy archive from before the paid-job guard without changing the receivable.
  await q('UPDATE field_jobs SET archived_at=NOW() WHERE workspace_id=? AND project_id=? AND id=?', [s.workspaceId, s.projectId, gone.id]);
  // Another tenant's receivable pointed at this tenant's job must not count.
  await q('INSERT INTO field_ar (workspace_id, project_id, job_id, amount_cents, paid_cents) VALUES (?,?,?,?,?)', [other.workspaceId, other.projectId, j1.id, 900000, 900000]);
  const [c] = await field.listCustomers(s, { search: 'Alderwood' });
  assert.equal(Number(c.jobs), 2, 'job count is not multiplied by receivable rows and excludes the archived job');
  assert.equal(c.paid_cents, 60000 + 2550);
  assert.equal(c.billed_cents, 150000 + 25000);
  assert.equal(typeof c.paid_cents, 'number');
  assert.equal(typeof c.billed_cents, 'number');
  assert.equal(field.fmtDate(c.first_job), '2026-05-01');
});

test('line writers reject archived jobs and bad sources', async () => {
  const s = await scopeFor('a@example.com');
  const job = await field.createJobTx(s, { customer_name: 'Pruitt' });
  await assert.rejects(field.addNote(s, { job_id: job.id, said: 'hi', source: 'bogus' }), /Source must be one of/);
  await field.archiveJob(s, { job_id: job.id });
  await assert.rejects(field.addNote(s, { job_id: job.id, said: 'late note' }), /archived/);
  await assert.rejects(field.addAr(s, { job_id: job.id, amount: '10' }), /archived/);
});

test('removeLine rejects archived jobs and leaves the line in place', async () => {
  const s = await scopeFor('a@example.com');
  const job = await field.createJobTx(s, { customer_name: 'Pruitt' });
  const ap = await field.addAp(s, { job_id: job.id, supplier: 'Acme', amount: '10' });
  await field.archiveJob(s, { job_id: job.id });
  await assert.rejects(field.removeLine(s, { line: 'ap', id: ap.id }), e => e.statusCode === 409 && /archived/.test(e.message));
  assert.equal((await q('SELECT COUNT(*) AS n FROM field_ap WHERE id=?', [ap.id]))[0].n, 1);
});

test('another tenant cannot pick a bid or remove a line (404, data unchanged)', async () => {
  const a = await scopeFor('a@example.com');
  const b = await scopeFor('b@example.com');
  const job = await field.createJobTx(a, { customer_name: 'Pruitt', price: '100' });
  const bid = await field.addBid(a, { job_id: job.id, label: 'Opt', amount: '500' });
  const ap = await field.addAp(a, { job_id: job.id, supplier: 'Acme', amount: '10' });
  const notFound = e => e.statusCode === 404;
  await assert.rejects(field.pickBid(b, { bid_id: bid.id }), notFound);
  await assert.rejects(field.removeLine(b, { line: 'ap', id: ap.id }), notFound);
  await assert.rejects(field.removeLine(b, { line: 'bid', id: bid.id }), notFound);
  const rec = await field.readJob(a, job.id);
  assert.equal(Number(rec.job.price_cents), 10000);
  assert.equal(rec.bids.length, 1); assert.equal(Number(rec.bids[0].picked), 0); assert.equal(rec.ap.length, 1);
});

// ---- final-review fixes ----
const depth = await import('../src/crm/depth.js');
async function wonSetup(s) {
  await crm.ensurePipeline(s);
  const board = await crm.readPipeline(s, {});
  return { open: board.stages.find(x => x.kind === 'open'), won: board.stages.find(x => x.kind === 'won') };
}

test('merging two contacts moves their jobs to the kept contact', async () => {
  const s = await scopeFor('a@example.com');
  const keep = await crm.createContactTx(s, { name: 'Ottoline Vex', email: 'ottoline@example.com' });
  const drop = await crm.createContactTx(s, { name: 'O. Vex' });
  const j1 = await field.createJobTx(s, { contact_id: keep.id, price: '100' });
  const j2 = await field.createJobTx(s, { contact_id: drop.id, price: '200' });
  await depth.mergeContacts(s, { keep_id: keep.id, merge_id: drop.id });
  const rows = await q('SELECT id, contact_id FROM field_jobs WHERE id IN (?,?) ORDER BY id', [j1.id, j2.id]);
  assert.deepEqual(rows.map(r => r.contact_id), [keep.id, keep.id]);
  const [c] = await field.listCustomers(s, { search: 'Ottoline' });
  assert.equal(c.id, keep.id);
  assert.equal(Number(c.jobs), 2);
  assert.equal((await field.listCustomers(s, { search: 'O. Vex' })).length, 0, 'the merged contact is archived');
});

test('a new job never attaches to an archived contact found by email', async () => {
  const s = await scopeFor('a@example.com');
  const old = await crm.createContactTx(s, { name: 'Persimmon Hale', email: 'persimmon@example.com' });
  await q('UPDATE crm_contacts SET archived_at=NOW() WHERE id=?', [old.id]);
  // The archived contact still holds the email (unique per project), so the new contact cannot take it: refused, not guessed.
  await assert.rejects(field.createJobTx(s, { customer_name: 'Persimmon Hale', customer_email: 'persimmon@example.com' }), e => e.statusCode === 409);
  assert.equal((await q('SELECT COUNT(*) AS n FROM field_jobs WHERE contact_id=?', [old.id]))[0].n, 0);
});

test('bulk move of deals into a Won stage creates one job per deal with its amount', async () => {
  const s = await scopeFor('a@example.com');
  const { open, won } = await wonSetup(s);
  const c = await crm.createContactTx(s, { name: 'Wendeline Crisp' });
  const d1 = await crm.createOpportunityTx(s, { contact_id: c.id, stage_id: open.id, title: 'Crisp gutters', amount_cents: 45000 });
  const d2 = await crm.createOpportunityTx(s, { contact_id: c.id, stage_id: open.id, title: 'Crisp porch' });
  await depth.bulkDeals(s, { op: 'move', ids: [d1.id, d2.id], stage_id: won.id });
  const jobs = await q('SELECT opportunity_id, price_cents, status FROM field_jobs WHERE project_id=? ORDER BY opportunity_id', [s.projectId]);
  assert.deepEqual(jobs.map(j => [j.opportunity_id, j.price_cents == null ? null : Number(j.price_cents), j.status]), [[d1.id, 45000, 'Sold'], [d2.id, null, 'Sold']]);
  await depth.bulkDeals(s, { op: 'move', ids: [d1.id, d2.id], stage_id: won.id });
  assert.equal((await q('SELECT COUNT(*) AS n FROM field_jobs WHERE project_id=?', [s.projectId]))[0].n, 2, 'moving again creates nothing new');
});

test('a duplicate Job ID or deal is a 409, not a 500', async () => {
  const s = await scopeFor('a@example.com');
  const { open } = await wonSetup(s);
  const c = await crm.createContactTx(s, { name: 'Tamsin Ploughwright' });
  const deal = await crm.createOpportunityTx(s, { contact_id: c.id, stage_id: open.id, title: 'Ploughwright roof' });
  await field.createJobTx(s, { contact_id: c.id, opportunity_id: deal.id });
  await assert.rejects(field.createJobTx(s, { contact_id: c.id, opportunity_id: deal.id }), e => e.statusCode === 409 && /already has a job/.test(e.message));
});

test('a typed Job ID without a suffix still moves the sequence past it', async () => {
  const s = await scopeFor('a@example.com');
  const YY = String(field.businessDay().yy).padStart(2, '0');
  await field.createJobTx(s, { customer_name: 'Fenwick Oddly', job_code: `${YY}-150` });
  const next = await field.createJobTx(s, { customer_name: 'Fenwick Oddly' });
  assert.equal(next.job_code, `${YY}-151-Oddly`);
});

test('removing a line logs what it held, money included', async () => {
  const s = await scopeFor('a@example.com');
  const job = await field.createJobTx(s, { customer_name: 'Pruitt' });
  const cost = await field.addCost(s, { job_id: job.id, materials: '710.40', materials_text: 'shingles' });
  const ap = await field.addAp(s, { job_id: job.id, supplier: 'Acme Supply', amount: '310.40', invoice_no: 'INV-7' });
  const ar = await field.addAr(s, { job_id: job.id, amount: '1,000', paid: '250' });
  const bid = await field.addBid(s, { job_id: job.id, label: 'Option 1', amount: '1,850' });
  for (const [line, id] of [['cost', cost.id], ['ap', ap.id], ['ar', ar.id], ['bid', bid.id]]) await field.removeLine(s, { line, id });
  const said = (await q("SELECT said FROM field_log WHERE job_id=? AND said LIKE 'Removed%' ORDER BY id", [job.id])).map(r => r.said);
  assert.deepEqual(said, [
    `Removed cost line #${cost.id}: Actual Materials $710.40 (shingles)`,
    `Removed A/P line #${ap.id}: Acme Supply $310.40, Invoice or Check # INV-7`,
    `Removed A/R line #${ar.id}: invoiced $1,000.00, paid $250.00`,
    `Removed bid option line #${bid.id}: "Option 1" $1,850.00`,
  ]);
});

test('Overview save keeps a blank status blank and stamps Date Completed like a move', async () => {
  const s = await scopeFor('a@example.com');
  // r11 BUG-053: the app now defaults a blank status; a legacy/imported job can still be blank, so make one by SQL.
  const made = await field.createJobTx(s, { customer_name: 'Pruitt', status: '' });
  assert.equal(made.status, 'Needs Bid');
  await q("UPDATE field_jobs SET status='' WHERE id=?", [made.id]);
  const job = await one('SELECT * FROM field_jobs WHERE id=?', [made.id]);
  assert.equal(job.status, '');
  const same = await field.updateJob(s, { job_id: job.id, revision: job.revision, status: '', crew: 'Crew B' });
  assert.equal(same.status, '', 'a blank status is not rewritten as Needs Bid');
  const done = await field.updateJob(s, { job_id: job.id, revision: same.revision, status: 'Completed', date_completed: '' });
  assert.equal(done.status, 'Completed');
  assert.equal(field.fmtDate(done.date_completed), field.businessDay().date);
  const typed = await field.createJobTx(s, { customer_name: 'Pruitt' });
  const kept = await field.updateJob(s, { job_id: typed.id, revision: typed.revision, status: 'Completed', date_completed: '2026-09-01' });
  assert.equal(field.fmtDate(kept.date_completed), '2026-09-01', 'a typed Date Completed wins');
});

test('the job page names a picked-bid price, and a rejected save stays red and keeps the typed price', async () => {
  const { buildApp } = await import('../src/app.js');
  const { signSession } = await import('../src/auth.js');
  const { createBrowser } = await import('./helpers.js');
  const pay = await import('../src/crm/payments.js');
  const app = await buildApp({ logger: false });
  try {
    const s = await scopeFor('ui-price@example.com');
    const job = await field.createJobTx(s, { customer_name: 'Ross', price: '8500' });
    const bid = await field.addBid(s, { job_id: job.id, label: 'Option 2', amount: '8500' });
    await field.pickBid(s, { bid_id: bid.id });
    const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: s.userId, wid: s.workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
    const page = await b.get(`/field/job?project=${s.projectId}&job=${job.id}`);
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /<span class="sub">picked bid option<\/span>/);
    assert.match(page.body, /Saving a different amount here replaces it/);
    const rec = await field.readJob(s, job.id);
    const bad = await b.post(`/field/job?project=${s.projectId}`, { action: 'update', job_id: String(job.id), revision: String(rec.job.revision), tab: 'overview', price: '$ 1,200' });
    assert.equal(bad.statusCode, 400);
    assert.match(bad.body, /class="flash flash-error"/);
    assert.match(bad.body, /role="alert"/);
    assert.match(bad.body, /must be a dollar amount/);
    assert.match(bad.body, /name="price" value="\$ 1,200"/);
    const stale = await b.post(`/field/job?project=${s.projectId}`, { action: 'update', job_id: String(job.id), revision: String(Number(rec.job.revision) - 1), tab: 'overview', price: '9200' });
    assert.equal(stale.statusCode, 409);
    assert.match(stale.body, /class="flash flash-error"/);
    assert.match(stale.body, /Refresh before saving/);
    assert.match(stale.body, /name="price" value="9200"/);
    const okSave = await b.post(`/field/job?project=${s.projectId}`, { action: 'update', job_id: String(job.id), revision: String(rec.job.revision), tab: 'overview', price: '9200' });
    assert.equal(okSave.statusCode, 302);
    assert.match(okSave.headers.location, /saved=update/);
    const after = await b.get(`/field/job?project=${s.projectId}&job=${job.id}`);
    assert.match(after.body, /<span class="sub">Repair Price<\/span>/);
    assert.doesNotMatch(after.body, /picked bid option/);
    assert.match(after.body, /name="price" value="9200.00"/);
    const made = await b.post(`/field/payments?project=${s.projectId}`, { action: 'save-product', tab: 'products', name: 'Drip edge', price: '12.50', unit: 'lf', taxable: '1' });
    assert.equal(made.statusCode, 302);
    const products = await pay.listProducts(s);
    assert.equal(products.length, 1);
    const edit = await b.get(`/field/payments?project=${s.projectId}&tab=products&product=${products[0].id}`);
    assert.match(edit.body, /name="product_id"/);
    assert.match(edit.body, /value="12.50"/);
    assert.match(edit.body, /Edit product/);
    const changed = await b.post(`/field/payments?project=${s.projectId}`, { action: 'save-product', tab: 'products', product_id: String(products[0].id), name: 'Drip edge', price: '15.00', unit: 'lf', taxable: '1' });
    assert.equal(changed.statusCode, 302);
    const again = await pay.listProducts(s);
    assert.equal(again.length, 1, 'editing a product does not insert a second one');
    assert.equal(Number(again[0].price_cents), 1500);
  } finally {
    await app.close();
  }
});
