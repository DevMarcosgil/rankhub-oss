// test/crm.lsa.test.js: Google Local Services leads into the CRM (lsa-leads-2026-10-06).
// Parser on anonymized fixtures (test/fixtures/lsa, same structure as the live emails, fake people); the upsert dedupes
// on lead id and matches contacts by phone/email; an import raises no workflow event and queues nothing; the page is
// owner/admin only and CSRF checked; the Gmail job is a no-op (no network) without gmail.readonly.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || 'test-client-id';
process.env.GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || 'test-client-secret';
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'lsa');
const fx = (name) => JSON.parse(fs.readFileSync(path.join(FIX, name), 'utf8'));
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const parse = await import('../src/crm/lsa-parse.js');
const lsa = await import('../src/crm/lsa.js');
const google = await import('../src/integrations/google.js');
const ads = await import('../src/crm/lsa-ads-api.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); await closePool(); });
beforeEach(resetTables);

async function scopeFor(email, domain = 'acmeroofing.example') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', domain]);
  return { workspaceId, projectId: p.insertId, userId, role: 'owner' };
}
const count = async (sql, args = []) => Number((await one(sql, args)).n);
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });

// ---------- parser ----------
test('parser: a call notice gives kind phone, the account, the call time in Eastern, and an id stable across paths', () => {
  const l = parse.parseLsaEmail(fx('call.json'));
  assert.equal(l.source, 'google_lsa'); assert.equal(l.kind, 'phone');
  assert.equal(l.lsa_customer_id, '000-000-0002');
  assert.equal(l.received_at, '2026-10-01T21:13:00.000Z', '5:13 PM EDT');
  assert.equal(l.name, null); assert.equal(l.phone, null); assert.equal(l.email, null); assert.equal(l.charged, null);
  assert.match(l.lead_id, /^call-[0-9a-f]{24}$/);
  const again = parse.parseLsaEmail({ ...fx('call.json'), messageId: 'another-id', date: null });
  assert.equal(again.lead_id, l.lead_id, 'same account + call minute = same lead, whatever the message id');
  assert.notEqual(parse.parseLsaEmail(fx('call-roofing.json')).lead_id, l.lead_id);
});

test('parser: a message request reads name, city, service type and message; the awexpress id is the lead id', () => {
  const l = parse.parseLsaEmail(fx('message-request.json'));
  assert.equal(l.kind, 'message'); assert.equal(l.lead_id, 'awx-5550001111');
  assert.equal(l.name, 'Jordan Testcase'); assert.equal(l.city, 'Berea'); assert.equal(l.job_type, 'Kitchen Cabinets');
  assert.equal(l.message, 'I would like a few kitchen cabinets replaced along with a new countertop and new flooring');
  assert.equal(l.received_at, '2026-09-11T15:30:00.000Z');
  assert.equal(l.lsa_customer_id, '000-000-0001');
  const anon = parse.parseLsaEmail(fx('message-request-anonymous.json'));
  assert.equal(anon.name, null, '"Potential Customer" is Google\'s placeholder, not a name');
  assert.equal(anon.job_type, 'Rentals');
});

test('parser: a follow-up message points at its conversation; promos and verification notices are not leads', () => {
  const r = parse.parseLsaEmail(fx('message-reply.json'));
  assert.equal(r.kind, 'message_reply'); assert.equal(r.parent_lead_id, 'awx-5550002222');
  assert.equal(r.message, 'Is this still available'); assert.match(r.lead_id, /^awx-5550002222-m[0-9a-f]{16}$/);
  assert.equal(parse.parseLsaEmail(fx('promo.json')), null);
  assert.equal(parse.parseLsaEmail(fx('verify.json')), null);
  assert.equal(parse.parseLsaEmail({ from: 'someone@example.com', subject: 'hi', text: 'A potential customer called you on 10/01/2026 at 5:13 PM.' }), null);
});

test('parser: booking (structure assumed) reads phone and email; pasted text splits into its emails', () => {
  const b = parse.parseLsaEmail(fx('booking-assumed.json'));
  assert.equal(b.kind, 'booking'); assert.equal(b.phone, '8595550142'); assert.equal(b.email, 'casey.example@rankhub-fixtures.com');
  assert.equal(b.city, 'Richmond, KY'); assert.equal(b.zip, '40475');
  const pasted = parse.parseLsaPaste(fs.readFileSync(path.join(FIX, 'pasted.txt'), 'utf8'));
  assert.deepEqual(pasted.map(x => x.kind), ['phone', 'message']);
  assert.equal(parse.parseLsaPaste(fs.readFileSync(path.join(FIX, 'pasted.txt'), 'utf8'))[1].lead_id, pasted[1].lead_id, 'a paste is stable');
  const { leads, errors } = parse.parseImportInput(JSON.stringify([pasted[0], { kind: 'nope', lead_id: 'x' }, { kind: 'phone', lead_id: 'bad id!' }]));
  assert.equal(leads.length, 1); assert.equal(errors.length, 2);
});

// ---------- upsert ----------
test('upsert: the same lead twice is 1 contact, 1 deal at New lead on the Customer journey, 1 note, tag + source', async () => {
  const s = await scopeFor('a@example.com');
  const lead = parse.parseLsaEmail(fx('message-request.json'));
  const r1 = await lsa.upsertLsaLead(s, lead);
  const r2 = await lsa.upsertLsaLead(s, lead);
  assert.equal(r1.status, 'created'); assert.equal(r2.status, 'duplicate');
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_contacts WHERE project_id=?', [s.projectId]), 1);
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_opportunities WHERE project_id=?', [s.projectId]), 1);
  const c = await one('SELECT * FROM crm_contacts WHERE id=?', [r1.contact_id]);
  assert.equal(c.name, 'Jordan Testcase'); assert.equal(c.source, 'Google LSA'); assert.equal(c.city, 'Berea');
  assert.deepEqual((await q('SELECT tag FROM crm_contact_tags WHERE contact_id=?', [c.id])).map(r => r.tag), ['lsa']);
  const d = await one('SELECT o.title, s.journey_step, p.name AS pipe FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id JOIN crm_pipelines p ON p.id=s.pipeline_id WHERE o.id=?', [r1.opportunity_id]);
  assert.deepEqual({ ...d }, { title: 'Kitchen Cabinets', journey_step: 'new_lead', pipe: 'Customer journey' });
  const notes = await q('SELECT body FROM crm_notes WHERE contact_id=?', [c.id]);
  assert.equal(notes.length, 1); assert.match(notes[0].body, /Kitchen Cabinets/); assert.match(notes[0].body, /new countertop/);
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_lead_sources WHERE project_id=? AND name='Google LSA'", [s.projectId]), 1);
  assert.equal(await count('SELECT COUNT(*) AS n FROM field_jobs WHERE project_id=?', [s.projectId]), 0, 'a New lead makes no Field job');
  // The deal shows on the board with the LSA filter.
  const board = await crm.readPipeline(s, { source: 'lsa' });
  assert.equal(board.total, 1); assert.equal(Number(board.items[0].from_lsa), 1);
});

test('upsert: an existing contact with the same phone gets the deal, no new contact; a reply is a note on the lead', async () => {
  const s = await scopeFor('b@example.com');
  const existing = await crm.createContactTx(s, { name: 'Casey Example', phone: '(859) 555-0142' });
  const r = await lsa.upsertLsaLead(s, parse.parseLsaEmail(fx('booking-assumed.json')));
  assert.equal(r.status, 'created'); assert.equal(r.contact_id, existing.id); assert.equal(r.contact_created, false);
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_contacts WHERE project_id=?', [s.projectId]), 1);
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_contact_tags WHERE contact_id=? AND tag='lsa'", [existing.id]), 1);
  const req = await lsa.upsertLsaLead(s, parse.parseLsaEmail(fx('message-request-anonymous.json')));
  assert.match((await one('SELECT name FROM crm_contacts WHERE id=?', [req.contact_id])).name, /^LSA message \(Winchester\)/);
  const reply = await lsa.upsertLsaLead(s, parse.parseLsaEmail(fx('message-reply.json')));
  assert.equal(reply.status, 'note'); assert.equal(reply.contact_id, req.contact_id); assert.equal(reply.opportunity_id, req.opportunity_id);
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_opportunities WHERE project_id=?', [s.projectId]), 2);
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_notes WHERE contact_id=?', [req.contact_id]), 2);
  // Another project of the same workspace keeps its own leads.
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [s.workspaceId, 'Realty', 'acmeproperty.example']);
  const r3 = await lsa.upsertLsaLead({ ...s, projectId: p2.insertId }, parse.parseLsaEmail(fx('message-request-anonymous.json')));
  assert.equal(r3.status, 'created');
});

test('import: no workflow event, no dispatcher job, nothing queued to send, even with published workflows listening', async () => {
  const s = await scopeFor('c@example.com');
  for (const t of ['contact_created', 'opportunity_created', 'note_added', 'contact_tag', 'pipeline_stage_changed']) {
    await q("INSERT INTO crm_workflows (workspace_id, project_id, name, status, draft_definition, trigger_type) VALUES (?,?,?,'published','{}',?)", [s.workspaceId, s.projectId, `wf ${t}`, t]);
  }
  const leads = ['call.json', 'message-request.json', 'message-request-anonymous.json', 'message-reply.json', 'booking-assumed.json'].map(f => parse.parseLsaEmail(fx(f)));
  const out = await lsa.importLsaLeads(s, leads);
  assert.equal(out.created, 4); assert.equal(out.notes, 1);
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_workflow_events'), 0);
  assert.equal(await count("SELECT COUNT(*) AS n FROM jobs WHERE type='crm_workflow_dispatch'"), 0);
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_messages'), 0);
  // Control: a normal contact create in the same project does raise the event (the workflows are live).
  await crm.createContactTx(s, { name: 'Control Person' });
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_workflow_events'), 1);
});

test('preview counts new, duplicates and kinds and writes nothing; Customer IDs keep other accounts out', async () => {
  const s = await scopeFor('d@example.com');
  const leads = ['call.json', 'call-roofing.json', 'message-request.json', 'message-request.json'].map(f => parse.parseLsaEmail(fx(f)));
  const p = await lsa.previewLsaLeads(s, leads);
  assert.equal(p.total, 4); assert.equal(p.new, 3); assert.equal(p.duplicates, 1); assert.deepEqual(p.by_kind, { phone: 2, message: 1 });
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_lsa_leads'), 0);
  const only = await lsa.previewLsaLeads(s, leads, { customerIds: ['000-000-0001'] });
  assert.equal(only.other_account, 1); assert.equal(only.new, 2);
  await lsa.importLsaLeads(s, leads, { customerIds: ['000-000-0001'] });
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_lsa_leads'), 2);
  assert.equal((await lsa.previewLsaLeads(s, leads, { customerIds: ['000-000-0001'] })).duplicates, 3);
});

// ---------- page + permissions ----------
test('page: owner previews then imports a paste; a member gets 403; a POST without the CSRF token is refused', async () => {
  const s = await scopeFor('e@example.com');
  const owner = createBrowser(app, { cookie: `rh_session=${session(s.userId, s.workspaceId)}` });
  const page = await owner.get(`/crm/lsa?project=${s.projectId}`);
  assert.equal(page.statusCode, 200); assert.match(page.body, /Import LSA leads/);
  const paste = fs.readFileSync(path.join(FIX, 'pasted.txt'), 'utf8');
  const pre = await owner.post(`/crm/lsa?project=${s.projectId}`, { action: 'preview', input: paste });
  assert.equal(pre.statusCode, 200); assert.match(pre.body, /Import 2/);
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_contacts'), 0, 'preview writes nothing');
  const imp = await owner.post(`/crm/lsa?project=${s.projectId}`, { action: 'import', input: paste });
  assert.equal(imp.statusCode, 200); assert.match(imp.body, /2 new leads/);
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_opportunities WHERE project_id=?', [s.projectId]), 2);
  const again = await owner.post(`/crm/lsa?project=${s.projectId}`, { action: 'import', input: paste });
  assert.match(again.body, /0 new leads, 0 follow-up messages added as notes, 2 already in/);
  const json = await owner.post(`/crm/lsa?project=${s.projectId}`, { action: 'preview', input: JSON.stringify([parse.parseLsaEmail(fx('call-roofing.json'))]) });
  assert.match(json.body, /Import 1/);

  const m = await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [s.workspaceId, 'm@example.com', 'Member', hashPassword('longenough123'), 'member']);
  const member = createBrowser(app, { cookie: `rh_session=${session(m.insertId, s.workspaceId)}` });
  assert.equal((await member.get(`/crm/lsa?project=${s.projectId}`)).statusCode, 403);
  assert.equal((await member.post(`/crm/lsa?project=${s.projectId}`, { action: 'import', input: paste })).statusCode, 403);
  const raw = await app.inject({ method: 'POST', url: `/crm/lsa?project=${s.projectId}`, headers: { cookie: `rh_session=${session(s.userId, s.workspaceId)}` }, payload: { action: 'save-settings', enabled: '1' } });
  assert.equal(raw.statusCode, 403); assert.match(raw.body, /csrf/);
  assert.equal((await lsa.lsaSettings(s.workspaceId, s.projectId)).enabled, false);
  // Another workspace's project id falls back to the caller's own project (never theirs).
  const other = await scopeFor('other@example.com');
  await owner.post(`/crm/lsa?project=${other.projectId}`, { action: 'save-settings', enabled: '1' });
  assert.equal((await lsa.lsaSettings(other.workspaceId, other.projectId)).enabled, false);
});

test('settings: on + Customer IDs saved; the Connect Gmail button shows until gmail.readonly is granted; /connect/google asks for it only then', async () => {
  const s = await scopeFor('f@example.com');
  const owner = createBrowser(app, { cookie: `rh_session=${session(s.userId, s.workspaceId)}` });
  let go = await owner.get('/connect/google');
  assert.doesNotMatch(decodeURIComponent(go.headers.location), /gmail\.readonly/, 'no Gmail scope while LSA is off');
  const bad = await owner.post(`/crm/lsa?project=${s.projectId}`, { action: 'save-settings', enabled: '1', customer_ids: '12345' });
  assert.equal(bad.statusCode, 400);
  const saved = await owner.post(`/crm/lsa?project=${s.projectId}`, { action: 'save-settings', enabled: '1', customer_ids: '000-000-0001' });
  assert.equal(saved.statusCode, 303);
  assert.deepEqual(await lsa.lsaSettings(s.workspaceId, s.projectId).then(x => [x.enabled, x.customer_ids]), [true, ['000-000-0001']]);
  let page = await owner.get(`/crm/lsa?project=${s.projectId}`);
  assert.match(page.body, /Connect Gmail to import LSA leads/);
  go = await owner.get(`/connect/google?next=${encodeURIComponent(`/crm/lsa?project=${s.projectId}`)}`);
  assert.match(decodeURIComponent(go.headers.location), /gmail\.readonly/);
  await google.saveConnector(s.workspaceId, { refresh_token: 'r', access_token: 'a', expires_at: Date.now() + 3600000, scope: `${google.scopesFor().join(' ')} ${lsa.GMAIL_SCOPE}` });
  page = await owner.get(`/crm/lsa?project=${s.projectId}`);
  assert.doesNotMatch(page.body, /Connect Gmail to import LSA leads/); assert.match(page.body, /Check Gmail now/);
});

// ---------- Gmail job ----------
const gmailMsg = (f, id, ms) => {
  const x = fx(f);
  return { id, internalDate: String(ms), payload: { mimeType: 'multipart/alternative', headers: [{ name: 'Authentication-Results', value: 'mx.google.com; dkim=pass header.i=@google.com' }, { name: 'From', value: x.from }, { name: 'Subject', value: x.subject }], parts: [{ mimeType: 'text/plain', body: { data: Buffer.from(x.text).toString('base64url') } }] } };
};

test('Gmail job: a no-op without gmail.readonly (no network call, nothing queued)', async () => {
  const s = await scopeFor('g@example.com');
  await lsa.saveLsaSettings(s, { enabled: '1', customer_ids: '000-000-0002' }); // the Gmail sync needs a Customer ID
  const http = async () => { throw new Error('network must not be called'); };
  assert.deepEqual(await lsa.syncLsaGmail(s, { http }), { skipped: 'needs_gmail' }, 'no Google connection at all');
  await google.saveConnector(s.workspaceId, { refresh_token: 'r', access_token: 'a', expires_at: Date.now() + 3600000, scope: google.scopesFor().join(' ') });
  assert.deepEqual(await lsa.syncLsaGmail(s, { http }), { skipped: 'needs_gmail' }, 'connected, but without Gmail');
  assert.equal(await lsa.ensureLsaSyncJobs(), 0);
  assert.equal(await count(`SELECT COUNT(*) AS n FROM jobs WHERE type='${lsa.LSA_SYNC_JOB}'`), 0);
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_contacts'), 0);
  await lsa.saveLsaSettings(s, { enabled: '0' });
  assert.deepEqual(await lsa.syncLsaGmail(s, { http }), { skipped: 'off' });
});

test('Gmail job: with the scope it reads only LSA mail, imports this account\'s leads once, and is queued every 15 minutes', async () => {
  const s = await scopeFor('h@example.com');
  await lsa.saveLsaSettings(s, { enabled: '1', customer_ids: '000-000-0001' });
  await google.saveConnector(s.workspaceId, { refresh_token: 'r', access_token: 'tok', expires_at: Date.now() + 3600000, scope: `${google.scopesFor().join(' ')} ${lsa.GMAIL_SCOPE}` });
  const box = { m1: gmailMsg('call-roofing.json', 'm1', 1789000000000), m2: gmailMsg('message-request.json', 'm2', 1789100000000), m3: gmailMsg('call.json', 'm3', 1789200000000), m4: gmailMsg('promo.json', 'm4', 1789300000000) };
  const calls = [];
  const http = async (url, opts) => {
    calls.push(url);
    assert.equal(opts.headers.Authorization, 'Bearer tok');
    const u = new URL(url);
    if (u.pathname.endsWith('/messages')) return { ok: true, json: async () => ({ messages: Object.keys(box).map(id => ({ id })) }) };
    const id = u.pathname.split('/').pop();
    return { ok: true, json: async () => box[id] };
  };
  const r = await lsa.syncLsaGmail(s, { http });
  assert.equal(r.emails, 4); assert.equal(r.created, 2); assert.equal(r.other_account, 1);
  assert.match(decodeURIComponent(calls[0]), /from:\(localservices-noreply@google\.com OR awexpress\.google\.com\) newer_than:60d/);
  const r2 = await lsa.syncLsaGmail(s, { http });
  assert.equal(r2.created, 0); assert.equal(r2.duplicates, 2);
  assert.match(decodeURIComponent(calls.find((c, i) => i > 0 && c.includes('/messages?'))), /after:\d+/);
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_opportunities WHERE project_id=?', [s.projectId]), 2);
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_workflow_events'), 0);
  const t0 = Date.now();
  assert.equal(await lsa.ensureLsaSyncJobs({ now: t0 }), 1);
  assert.equal(await lsa.ensureLsaSyncJobs({ now: t0 + 60000 }), 0, 'not again within 15 minutes');
  assert.equal(await lsa.ensureLsaSyncJobs({ now: t0 + 16 * 60000 }), 1);
  assert.equal(await count(`SELECT COUNT(*) AS n FROM jobs WHERE type='${lsa.LSA_SYNC_JOB}' AND state='queued'`), 1, 'deduped while queued');
});

test('Ads API adapter is a disabled stub that names what is missing', async () => {
  assert.equal(ads.enabled(), false);
  const r = await ads.listLeads({});
  assert.equal(r.enabled, false); assert.equal(r.leads.length, 0); assert.ok(r.needs.items.some(i => /developer token/i.test(i)));
  assert.equal(ads.toLead({ localServicesLead: { id: '9', leadType: 'PHONE_CALL' } }, '1').lead_id, 'ads-9');
});
