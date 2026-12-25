// Roofr L5 RX-w1-55 (job Inbox tab) and RX-w5-26 (email and text messages in the job thread). Real database, real app.
// Needs the test database (npm test provides it); not run on the laptop. Fixture names are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const jobInbox = await import('../src/field/job-inbox.js');

let app; let seq = 0;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const cookie = (userId, workspaceId) => `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}`;
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = Number(p.insertId);
  const b = createBrowser(app, { cookie: cookie(userId, workspaceId) });
  const scope = { workspaceId, projectId, userId };
  const must = async (tool, payload) => { const r = await b.post(`/crm/${tool}?format=json&project=${projectId}`, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  const jobJson = async (jobId, extra = '', client = b) => client.get(`/field/job?project=${projectId}&job=${jobId}&format=json${extra}`);
  const jobHtml = async (jobId, extra = '', client = b) => client.get(`/field/job?project=${projectId}&job=${jobId}${extra}`);
  return { workspaceId, userId, projectId, scope, b, must, jobJson, jobHtml };
}
async function member(t, name, permissions) {
  seq += 1;
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `m${seq}@example.com`, hashPassword('longenough123'), name, 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${seq}`, permissions });
  await team.setUserRole(t.scope, { user_id: u.insertId, role_id: role.id });
  return { id: Number(u.insertId), b: createBrowser(app, { cookie: cookie(u.insertId, t.workspaceId) }) };
}
// A contact with one conversation on a channel and one received message.
async function thread(t, name, channel, body = 'Need a quote') {
  const c = await t.must('contacts', { action: 'create', name, email: `${name.toLowerCase().replace(/\W+/g, '')}@example.com`, phone: '(859) 555-0123' });
  const conv = await t.must('conversations', { action: 'open', contact_id: c.id, channel });
  await t.must('conversations', { action: 'log-inbound', conversation_id: conv.id, subject: 'Hi', body });
  return { contactId: Number(c.id), convId: Number(conv.id) };
}
// An outbound message that went out (status sent), made the conversation's last message.
async function sent(t, convId, channel, body, at) {
  const r = await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, created_at) VALUES (?,?,?,?,'outbound','x@example.com','Re: Hi',?,'sent',?)", [t.workspaceId, t.projectId, convId, channel, body, at]);
  await q('UPDATE crm_conversations SET last_message_id=?, last_preview=?, last_message_at=? WHERE id=?', [r.insertId, body.slice(0, 200), at, convId]);
  return Number(r.insertId);
}
async function job(t, code, contactId) {
  const r = await q('INSERT INTO field_jobs (workspace_id, project_id, job_code, contact_id) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, code, contactId ?? null]);
  return Number(r.insertId);
}
const panel = async (t, jobId, kind = '', client) => { const r = await t.jobJson(jobId, `&tab=inbox${kind ? `&inbox=${kind}` : ''}`, client); assert.equal(r.statusCode, 200, r.body); return r.json().extra.job_inbox; };
const items = async (t, jobId, client) => { const r = await t.jobJson(jobId, '&tab=thread', client); assert.equal(r.statusCode, 200, r.body); return r.json().extra.thread.items; };

test('panel: only this job\'s conversations; extra job contacts included; another job\'s and strangers stay out', async () => {
  const t = await tenant('owner@example.com');
  const owner = await thread(t, 'Owner Olive', 'email');
  const adjuster = await thread(t, 'Adjuster Ada', 'sms');
  await thread(t, 'Stranger Sam', 'email');
  const other = await thread(t, 'Other Job Oz', 'sms');
  const j1 = await job(t, 'J-1', owner.contactId);
  const j2 = await job(t, 'J-2', other.contactId);
  await q('INSERT INTO field_job_contacts (workspace_id, project_id, job_id, contact_id, label) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, j1, adjuster.contactId, 'Adjuster']);
  const p1 = await panel(t, j1);
  assert.deepEqual(p1.rows.map((r) => r.contact_name).sort(), ['Adjuster Ada', 'Owner Olive']);
  assert.deepEqual(p1.counts, { all: 2, emails: 1, texts: 1 });
  assert.deepEqual((await panel(t, j2)).rows.map((r) => r.contact_name), ['Other Job Oz']);
  const row = p1.rows.find((r) => r.contact_name === 'Owner Olive');
  assert.equal(row.href, `/crm/conversations?project=${t.projectId}&c=${owner.convId}&job=${j1}`);
  assert.ok(!/Need a quote/.test(row.href), 'no message text in a URL');
});

test('panel: Emails and Texts tabs filter by channel, All shows both, a bogus tab means All', async () => {
  const t = await tenant('tabs@example.com');
  const mail = await thread(t, 'Mail Mia', 'email'); const text = await thread(t, 'Text Tom', 'sms');
  const j = await job(t, 'J-3', mail.contactId);
  await q('INSERT INTO field_job_contacts (workspace_id, project_id, job_id, contact_id) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, j, text.contactId]);
  assert.deepEqual((await panel(t, j, 'emails')).rows.map((r) => r.contact_name), ['Mail Mia']);
  assert.deepEqual((await panel(t, j, 'texts')).rows.map((r) => r.contact_name), ['Text Tom']);
  assert.equal((await panel(t, j, 'all')).rows.length, 2);
  assert.equal((await panel(t, j, 'bogus')).rows.length, 2);
  assert.deepEqual((await panel(t, j, 'texts')).counts, { all: 2, emails: 1, texts: 1 }, 'counts stay for every tab');
});

test('panel and thread show direction: received and sent', async () => {
  const t = await tenant('dir@example.com');
  const a = await thread(t, 'Dir Dee', 'email', 'First from the customer');
  const j = await job(t, 'J-4', a.contactId);
  await sent(t, a.convId, 'email', 'We will be there Tuesday', '2026-11-20 10:00:00');
  const p = await panel(t, j);
  assert.equal(p.rows[0].direction, 'outbound'); assert.equal(p.rows[0].direction_label, 'Sent'); assert.equal(p.rows[0].message_count, 2);
  const msgs = (await items(t, j)).filter((i) => i.type === 'email');
  assert.deepEqual(msgs.map((m) => m.direction).sort(), ['inbound', 'outbound']);
  assert.deepEqual(msgs.map((m) => m.direction_label).sort(), ['Received', 'Sent']);
  const html = (await t.jobHtml(j, '&tab=inbox')).body;
  assert.match(html, /Open in inbox/); assert.match(html, /aria-label="Message type"/); assert.match(html, />Sent</);
  assert.match(html, /href="\/crm\/conversations\?project=\d+&amp;c=\d+&amp;job=\d+"/, 'links escape & as &amp;');
});

test('Notes & activity filters the merged thread once and keeps counts for every filter', async () => {
  const t = await tenant('activity@example.com');
  const contact = await thread(t, 'Alex Oak', 'email', 'Morning works for me');
  const j = await job(t, 'ACTIVITY-1', contact.contactId);
  await sent(t, contact.convId, 'email', 'Your inspection is booked', '2026-11-20 10:00:00');
  const addDraft = (status, body) => q(`INSERT INTO crm_messages
    (workspace_id, project_id, conversation_id, channel, direction, status, body)
    VALUES (?,?,?,'email','outbound',?,?)`, [t.workspaceId, t.projectId, contact.convId, status, body]);
  await addDraft('draft', 'Proposed inspection date');
  await addDraft('blocked', 'Blocked message');
  await addDraft('discarded', 'Discarded message');
  const read = async (query) => {
    const res = await t.jobJson(j, '&tab=thread' + query);
    assert.equal(res.statusCode, 200, res.body);
    return res.json().extra;
  };
  const all = await read('&show=unrecognized');
  assert.equal(all.thread_filter, 'all');
  assert.equal(all.thread.filter_counts.all, all.thread.items.length);
  assert.equal(all.thread.filter_counts.messages, 3);
  assert.equal(all.thread.filter_counts.inbound, 1);
  assert.equal(all.thread.filter_counts.outbound, 2);
  assert.equal(all.thread.filter_counts.sent, 1);
  assert.ok(all.thread.items.every(item => item.status !== 'draft'));
  const received = await read('&show=inbound');
  assert.deepEqual(received.thread.items.map(item => item.direction), ['inbound']);
  assert.deepEqual(received.thread.filter_counts, all.thread.filter_counts);
  assert.deepEqual((await read('&inbox=sent')).thread.items.map(item => item.status).sort(), ['draft', 'sent']);
  assert.deepEqual((await read('&show=sent')).thread.items.map(item => item.status), ['sent']);
  const rendered = await t.jobHtml(j, '&tab=thread&show=messages');
  assert.equal(rendered.statusCode, 200, rendered.body);
  const section = rendered.body.split('data-job-inbox-activity>')[1].split('</section>')[0];
  assert.match(section, /show=messages" aria-current="page"/);
  assert.equal(section.split('Your inspection is booked').length - 1, 1);
  assert.equal(section.split('Morning works for me').length - 1, 1);
  assert.match(section, /Proposed inspection date/);
  assert.match(section, />not sent</);
  assert.doesNotMatch(section, /Blocked message|Discarded message/);
  assert.match(section, /Open in inbox/);
  const inbox = (await t.jobHtml(j, '&tab=inbox&inbox=emails')).body;
  assert.match(inbox, /id="job-inbox"/);
  assert.doesNotMatch(inbox, /data-job-inbox-activity/);
  const rep = await member(t, 'Riley Representative', ['jobs.view', 'crm.assigned_only']);
  assert.deepEqual((await t.jobJson(j, '&tab=thread&show=messages', rep.b)).json().extra.thread.items, []);
  await q('UPDATE crm_contacts SET owner_id=? WHERE id=?', [rep.id, contact.contactId]);
  assert.equal((await t.jobJson(j, '&tab=thread&show=messages', rep.b)).json().extra.thread.filter_counts.messages, 3);
  const other = await tenant('other-activity@example.com');
  assert.equal((await other.jobJson(j, '&tab=thread&show=messages')).statusCode, 404);
  await q("UPDATE workspace_apps SET status='canceled' WHERE workspace_id=? AND app='crm'", [t.workspaceId]);
  assert.deepEqual((await read('&show=outbound')).thread.items.map(item => item.status), ['sent']);
});

test('thread: email and text messages are entries, newest first, with their direction and a link; drafts, notes and discarded rows are left out', async () => {
  const t = await tenant('thread@example.com');
  const a = await thread(t, 'Thread Tia', 'sms', 'Can you come Friday?');
  const j = await job(t, 'J-5', a.contactId);
  await q("UPDATE crm_messages SET created_at='2026-11-18 09:00:00' WHERE conversation_id=?", [a.convId]);
  await sent(t, a.convId, 'sms', 'Yes, Friday works', '2026-11-19 09:00:00');
  await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status) VALUES (?,?,?,?,'outbound','x','','Unsent draft text','draft')", [t.workspaceId, t.projectId, a.convId, 'sms']);
  await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status) VALUES (?,?,?,?,'note','','','Internal note text','note')", [t.workspaceId, t.projectId, a.convId, 'sms']);
  await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status) VALUES (?,?,?,?,'outbound','x','','Discarded text','discarded')", [t.workspaceId, t.projectId, a.convId, 'sms']);
  const list = await items(t, j);
  const msgs = list.filter((i) => i.type === 'sms');
  assert.deepEqual(msgs.map((m) => m.text), ['Re: Hi — Yes, Friday works', 'Hi — Can you come Friday?']);
  assert.equal(msgs[0].label, 'Text'); assert.equal(msgs[0].message_href, `/crm/conversations?project=${t.projectId}&c=${a.convId}&job=${j}`);
  assert.ok(!JSON.stringify(list).includes('Unsent draft text') && !JSON.stringify(list).includes('Internal note text') && !JSON.stringify(list).includes('Discarded text'));
  const html = (await t.jobHtml(j, '&tab=thread')).body;
  assert.match(html, /Open in inbox/); assert.match(html, /Received/);
});

test('escaping: a message body with HTML is printed as text, in the thread and the panel', async () => {
  const t = await tenant('xss@example.com');
  const a = await thread(t, 'Xss Xena', 'email', '<script>alert(1)</script><img src=x onerror=alert(2)>');
  const j = await job(t, 'J-6', a.contactId);
  await q('UPDATE crm_conversations SET last_preview=? WHERE id=?', ['<script>alert(3)</script>', a.convId]);
  const th = (await t.jobHtml(j, '&tab=thread')).body;
  const pn = (await t.jobHtml(j, '&tab=inbox')).body;
  for (const html of [th, pn]) {
    assert.ok(!html.includes('<script>alert'), 'no raw script from a message');
    assert.ok(!html.includes('<img src=x'), 'no raw image from a message');
  }
  assert.match(th, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(pn, /&lt;script&gt;alert\(3\)&lt;\/script&gt;/);
});

test('long bodies are shortened in the thread', async () => {
  const t = await tenant('long@example.com');
  const a = await thread(t, 'Long Lou', 'email', 'x'.repeat(5000));
  const j = await job(t, 'J-7', a.contactId);
  const m = (await items(t, j)).find((i) => i.type === 'email');
  assert.ok(m.text.length <= 400, `${m.text.length}`);
});

test('isolation: another workspace and another project never see these messages; a foreign job id gives nothing', async () => {
  const a = await tenant('a@example.com'); const b = await tenant('b@example.com');
  const ac = await thread(a, 'Ay Contact', 'email', 'Secret from A');
  const aj = await job(a, 'A-1', ac.contactId);
  const bc = await thread(b, 'Bee Contact', 'email', 'Secret from B');
  const bj = await job(b, 'B-1', bc.contactId);
  // B opens A's job id: the job page is a 404 (not B's), and the module returns nothing for it.
  assert.equal((await b.jobJson(aj, '&tab=inbox')).statusCode, 404);
  assert.equal((await b.jobJson(aj, '&tab=thread')).statusCode, 404);
  assert.deepEqual(await jobInbox.messagesForJob(b.scope, aj), []);
  const foreign = await jobInbox.panelForJob(b.scope, aj);
  assert.equal(foreign.visible, false); assert.equal(foreign.rows.length, 0);
  assert.ok(!JSON.stringify(await items(b, bj)).includes('Secret from A'));
  // Another project of the same workspace: its job id, read with this project's scope, gives nothing.
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second-a.example']);
  const other = { ...a.scope, projectId: Number(p2.insertId) };
  assert.deepEqual(await jobInbox.messagesForJob(other, aj), []);
  assert.equal((await jobInbox.panelForJob(other, aj)).visible, false);
  // A message row of project 2 on a contact of project 1 is not reached through project 1's job.
  const conv2 = await q("INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel, status) VALUES (?,?,?,'email','open')", [a.workspaceId, Number(p2.insertId), ac.contactId]);
  await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status) VALUES (?,?,?,'email','inbound','','','Cross-project text','received')", [a.workspaceId, Number(p2.insertId), conv2.insertId]);
  assert.ok(!JSON.stringify(await items(a, aj)).includes('Cross-project text'));
  assert.equal((await panel(a, aj)).rows.length, 1);
});

test('permission: a login limited to its own contacts (crm.assigned_only) sees no messages for contacts it does not own; its own show', async () => {
  const t = await tenant('perm@example.com');
  const mine = await thread(t, 'Mine Mo', 'email', 'Mine message');
  const theirs = await thread(t, 'Theirs Thea', 'sms', 'Theirs message');
  const j = await job(t, 'J-8', theirs.contactId);
  await q('INSERT INTO field_job_contacts (workspace_id, project_id, job_id, contact_id) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, j, mine.contactId]);
  const rep = await member(t, 'Riley Rep', ['jobs.view', 'crm.assigned_only']);
  // Without ownership: nothing in the panel and nothing in the thread.
  assert.equal((await panel(t, j, '', rep.b)).rows.length, 0);
  assert.deepEqual((await items(t, j, rep.b)).filter((i) => i.type === 'email' || i.type === 'sms'), []);
  const html = (await t.jobHtml(j, '&tab=inbox', rep.b)).body;
  assert.ok(!html.includes('Theirs message') && !html.includes('Mine message')); // the job header names its customer; the message text must not show
  // Owner of one contact: only that one.
  await q('UPDATE crm_contacts SET owner_id=? WHERE id=?', [rep.id, mine.contactId]);
  assert.deepEqual((await panel(t, j, '', rep.b)).rows.map((r) => r.contact_name), ['Mine Mo']);
  assert.deepEqual((await items(t, j, rep.b)).filter((i) => i.type === 'email' || i.type === 'sms').map((i) => i.author), ['Mine Mo']);
  // The workspace owner still sees both.
  assert.equal((await panel(t, j)).rows.length, 2);
});

test('permission: an assigned-only crew login cannot open an unassigned job\'s Inbox tab (404, like the job)', async () => {
  const t = await tenant('crew@example.com');
  const a = await thread(t, 'Crew Cy', 'email');
  const j = await job(t, 'J-9', a.contactId);
  const crew = await member(t, 'Casey Crew', ['jobs.view', 'jobs.assigned_only']);
  assert.equal((await t.jobJson(j, '&tab=inbox', crew.b)).statusCode, 404);
  assert.equal((await jobInbox.panelForJob({ ...t.scope, userId: crew.id }, j)).visible, false);
  await team.assign(t.scope, { job_id: j, user_id: crew.id });
  assert.equal((await t.jobJson(j, '&tab=inbox', crew.b)).statusCode, 200);
});

test('the Inbox tab shows no form until a compose choice is made, and the Compose menu links to the job compose form (RX-w1-43)', async () => {
  const t = await tenant('ro@example.com');
  const a = await thread(t, 'Ro Rae', 'email');
  const j = await job(t, 'J-10', a.contactId);
  const html = (await t.jobHtml(j, '&tab=inbox')).body;
  const sectionStart = html.indexOf('id="job-inbox"');
  assert.ok(sectionStart > 0);
  const section = html.slice(sectionStart, html.indexOf('</section>', sectionStart));
  assert.ok(!/<form/.test(section), 'no form inside the panel');
  assert.match(section, /compose=email/);
});
