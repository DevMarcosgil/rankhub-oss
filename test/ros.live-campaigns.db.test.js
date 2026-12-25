import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
process.env.LIVE_CAMPAIGNS = '1';
await ensureTestDb();
const { q, one, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');

let app, me, other, campaignId, month;
const today = new Date().toISOString().slice(0, 10);
month = today.slice(0, 7);
const plan = { action: 'start', tactic: 'search', owner: 'Morgan', objective: 'Test verified project examples', stop: 'Margin turns negative', goal: '3', wins: '2', weeks: '3', cap: '80.09', hours: '30', margin: '50.40' };

before(async () => {
  await resetTables();
  app = await buildApp({ logger: false });
  async function owner(name) {
    const user = await createWorkspaceWithOwner({ email: name + '@example.org', password: 'test-password-123', workspaceName: name });
    await setWorkspaceApps(user.workspaceId, APP_KEYS);
    const project = (await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,?, '')", [user.workspaceId, name + ' HQ'])).insertId;
    const browser = createBrowser(app, { cookie: 'rh_session=' + signSession({ uid: user.userId, wid: user.workspaceId, sv: 0, exp: Date.now() + 3600000 }) });
    return { browser, project, ...user };
  }
  me = await owner('livefrontier');
  other = await owner('liveseparate');
  const { browser, project, workspaceId, userId } = me;
  const board = '/ros/grow/territories?project=' + project;
  const area = (await browser.post(board + '&format=json', { action: 'claim', name: 'The Heights', lat: '38', lon: '-85', radiusKm: '8' })).json().id;
  assert.ok(area, 'territory created');
  const campaigns = '/ros/grow/campaigns?project=' + project;
  const res = await browser.post(campaigns + '&format=json&vertical=services', { ...plan, area });
  assert.equal(res.statusCode, 200, res.body.slice(0, 160));
  campaignId = res.json().id;
  // One entered round: spend $10.01, receipts $160 — must stay labelled entered.
  const round = await browser.post(campaigns + '&format=json&vertical=services',
    { action: 'record', id: campaignId, revision: 1, leads: 5, qualified: 3, won: 1, spent: '10.01', revenue: '160', costs: '35.15', hours: '4.5', lesson: 'Confirm job scope', decision: 'continue' });
  assert.equal(round.statusCode, 200, round.body.slice(0, 160));

  // Real operating records. Ground truth for the dashboard:
  //  in-area job (38.01,-85.01, rooftop) received+booked+completed this month, with its lead
  //  outside job (39.5,-84) with its lead; location-less job with its lead; one lead with no job
  const opp = async () => (await q('INSERT INTO crm_opportunities (workspace_id,project_id,contact_id,stage_id,title) VALUES (?,?,1,1,?)',
    [workspaceId, project, 'Lead ' + Math.random()])).insertId;
  const contact = (await q('INSERT INTO crm_contacts (workspace_id,project_id,name,phone) VALUES (?,?,?,?)',
    [workspaceId, project, 'Casey', '555-0100'])).insertId;
  await q('UPDATE crm_opportunities SET contact_id=? WHERE workspace_id=?', [contact, workspaceId]);
  const oppIn = await opp(), oppOut = await opp(), oppNoLoc = await opp(), oppSolo = await opp();
  const job = async (code, lat, lng, precision, oppId, booked, completed) =>
    q(`INSERT INTO field_jobs (workspace_id,project_id,job_code,contact_id,opportunity_id,lat,lng,geocode_precision,date_received,date_contract,date_completed)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [workspaceId, project, code, contact, oppId, lat, lng, precision, today, booked ? today : null, completed ? today : null]);
  await job('26-LC1', 38.01, -85.01, 'rooftop', oppIn, true, true);
  await job('26-LC2', 39.5, -84, 'rooftop', oppOut, false, false);
  await job('26-LC3', null, null, null, oppNoLoc, false, false);
  await q('INSERT INTO books_marketing_spend (workspace_id,project_id,month,channel,spend_cents) VALUES (?,?,?,?,12345)',
    [workspaceId, project, month, 'Search ads']);
  // A second Books entry whose channel matches no campaign: the unmatched part
  // of the Books reconciliation (matched + unmatched must equal the total).
  await q('INSERT INTO books_marketing_spend (workspace_id,project_id,month,channel,spend_cents) VALUES (?,?,?,?,5000)',
    [workspaceId, project, month, 'Radio jingles']);
  await q('INSERT INTO competitor_watch (project_id,domain) VALUES (?,?)', [project, 'rival.example']);
  await q('INSERT INTO competitor_snapshots (project_id,domain,month,organic_etv,organic_count,paid_etv) VALUES (?,?,?,1000,42,50)',
    [project, 'rival.example', month]);
  const prior = month.slice(5) === '01' ? (Number(month.slice(0, 4)) - 1) + '-12' : month.slice(0, 5) + String(Number(month.slice(5)) - 1).padStart(2, '0');
  await q('INSERT INTO competitor_snapshots (project_id,domain,month,organic_etv,organic_count,paid_etv) VALUES (?,?,?,800,40,50)',
    [project, 'rival.example', prior]);
  void userId;
});
after(async () => { await app?.close(); await closePool(); });

const live = async (b, extra = '') => (await b.get('/ros/grow/campaigns-live?project=' + me.project + '&format=json' + extra));
test('auto-fed counts equal the seeded operating records, sources labelled', async () => {
  const r = await live(me.browser);
  assert.equal(r.statusCode, 200, r.body.slice(0, 200));
  const book = r.json();
  const c = book.campaigns.find(x => x.id === campaignId);
  assert.ok(c, 'campaign present');
  assert.equal(c.attribution, 'territory');
  // Direct table counts (ground truth, independent of the dashboard code):
  const direct = await one(`SELECT
    (SELECT COUNT(*) FROM field_jobs WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND lat IS NOT NULL AND geocode_precision='rooftop') located,
    (SELECT COUNT(*) FROM field_jobs WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND lat IS NULL) unlocated,
    (SELECT COUNT(*) FROM crm_opportunities WHERE workspace_id=? AND project_id=? AND archived_at IS NULL) leads`,
    [me.workspaceId, me.project, me.workspaceId, me.project, me.workspaceId, me.project]);
  assert.equal(Number(direct.located), 2);
  assert.equal(Number(direct.unlocated), 1);
  assert.equal(Number(direct.leads), 4);
  const row = c.months.find(m => m.month === month);
  assert.equal(row.leads, 1, 'only the in-area linked lead counts');
  assert.equal(row.leadsUnattributed, 2, 'no-location lead + jobless lead are unattributed, not guessed');
  assert.equal(row.leadsOutside, 1);
  assert.equal(row.received, 1);
  assert.equal(row.booked, 1);
  assert.equal(row.completed, 1);
  assert.equal(c.unattributed.jobsNoLocation, 1);
  assert.equal(c.unattributed.jobsOutside, 1);
  // Entered figures stay separate and labelled, never blended into auto counts.
  assert.equal(row.enteredSpend, 1001);
  assert.equal(row.enteredRevenue, 16000);
  assert.equal(c.totals.spent, 1001);
  // Books spend is whole-business and labelled unallocated.
  assert.equal(book.booksSpend.length, 1);
  assert.equal(book.booksSpend[0].total, 17345);
  assert.match(book.sources.books, /not split by campaign/);
  // Reconciliation: ONE Books universe, partitioned — campaign-matched +
  // unmatched = total, and entered (journal) spend never leaks into it.
  const directBooks = await one('SELECT COALESCE(SUM(spend_cents),0) total FROM books_marketing_spend WHERE workspace_id=? AND project_id=?',
    [me.workspaceId, me.project]);
  const recon = book.booksReconciliation;
  assert.ok(recon, 'reconciliation present');
  assert.equal(recon.total, Number(directBooks.total));
  assert.equal(recon.total, 17345);
  assert.equal(recon.matched, 12345, "'Search ads' matches the campaign's search tactic");
  assert.equal(recon.unmatched, 5000, "'Radio jingles' matches no campaign");
  assert.equal(recon.matched + recon.unmatched, recon.total, 'reconciles by construction');
  assert.equal(recon.perCampaign.find(x => x.id === campaignId)?.matched, 12345);
  assert.ok(!recon.channels.some(x => x.channel === 'entered'), 'entered spend is a different source');
  // Rivals from snapshots, with month-over-month change.
  assert.equal(book.rivals.length, 1);
  assert.equal(book.rivals[0].domain, 'rival.example');
  assert.equal(book.rivals[0].organicEtv, 1000);
  assert.equal(book.rivals[0].etvChange, 200);
});

test('playing the game does not move the live numbers', async () => {
  const before = (await live(me.browser)).json().campaigns.find(x => x.id === campaignId);
  // A played game month, written exactly where the game keeps its state.
  const doc = JSON.stringify({ version: 1, state: { month: 3 }, history: [{}, {}, {}], branches: [] });
  await q(`INSERT INTO ros_learning_records (user_id,workspace_id,project_id,track,revision,progress,sharing,target_day)
           VALUES (?,?,?,'market',1,?,0,NULL)`, [me.userId, me.workspaceId, me.project, doc]);
  const after = (await live(me.browser)).json().campaigns.find(x => x.id === campaignId);
  assert.deepEqual(after.months, before.months);
  assert.deepEqual(after.auto, before.auto);
});

test('page renders, CSV exports the real table, other workspace is shut out', async () => {
  const page = await me.browser.get('/ros/grow/campaigns-live?project=' + me.project);
  assert.equal(page.statusCode, 200, page.body.slice(0, 200));
  assert.match(page.body, /Live campaigns/);
  assert.match(page.body, /The Heights/);
  assert.match(page.body, /not split by campaign|never added together/);
  assert.match(page.body, /Books spend \$173\.45 = campaign-matched \$123\.45 \+ unmatched \$50\.00/);
  const csv = await me.browser.get('/ros/grow/campaigns-live?project=' + me.project + '&format=csv&id=' + campaignId);
  assert.equal(csv.statusCode, 200);
  assert.match(csv.headers['content-type'], /text\/csv/);
  assert.match(csv.body, /Jobs booked \(contract date\)/);
  assert.match(csv.body, /Books marketing spend \(whole business\)/);
  assert.match(csv.body, /rival\.example organic value estimate/);
  const denied = await other.browser.get('/ros/grow/campaigns-live?project=' + me.project + '&format=json');
  assert.equal(denied.statusCode, 404);
});

test('reconciliation line renders even with no Books spend rows (zeros)', async () => {
  // The `other` workspace/project has no campaigns and zero
  // books_marketing_spend rows: the Books card shows its empty state AND the
  // tie-out line must still render with $0.00 figures — it is not gated on
  // there being spend to reconcile.
  const directBooks = await one('SELECT COUNT(*) n FROM books_marketing_spend WHERE workspace_id=? AND project_id=?',
    [other.workspaceId, other.project]);
  assert.equal(Number(directBooks.n), 0, 'fixture has no Books rows');
  const json = await other.browser.get('/ros/grow/campaigns-live?project=' + other.project + '&format=json');
  assert.equal(json.statusCode, 200, json.body.slice(0, 200));
  const recon = json.json().booksReconciliation;
  assert.ok(recon, 'reconciliation constructed with no Books rows');
  assert.equal(recon.total, 0);
  assert.equal(recon.matched, 0);
  assert.equal(recon.unmatched, 0);
  const page = await other.browser.get('/ros/grow/campaigns-live?project=' + other.project);
  assert.equal(page.statusCode, 200, page.body.slice(0, 200));
  assert.match(page.body, /No marketing spend recorded in Books yet/);
  assert.match(page.body, /Books spend \$0\.00 = campaign-matched \$0\.00 \+ unmatched \$0\.00/);
});
