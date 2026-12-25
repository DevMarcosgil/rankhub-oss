import { browserRequest } from './helpers.js';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { dbAvailable, resetTables, cookieFrom } from './helpers.js';

delete process.env.SMTP_HOST;

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { tick } = await import('../src/jobs.js');
const reportJob = await import('../src/jobs/report_email.js');
const mail = await import('../src/integrations/mail.js');
const { getTool } = await import('../src/tools/registry.js');
const { TEMPLATES } = await import('../src/tools/reports.js');

let app;
before(async () => {
  if (!ok) throw new Error('test DB unavailable');
  app = await buildApp({ logger: false });
  // routes/extra.js is registered by buildApp() since the phase-E merge
});
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

async function signupWithProject() {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'r@example.com', password: 'longenough123', name: 'R', workspace: 'R Co' } });
  const cookie = cookieFrom(res);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '2840' } });
  return { cookie, project: await one('SELECT * FROM projects') };
}

test('create a report, share link renders 200 without auth, delete kills it', async () => {
  const { cookie, project } = await signupWithProject();
  let res = await browserRequest(app, { method: 'POST', url: '/x/reports', headers: { cookie }, payload: { project: String(project.id), name: 'Monthly for CRR', widgets: ['seo/dashboard', 'ai/visibility', 'traffic/audience-overlap', 'bogus/key'], schedule: 'weekly', recipient: 'client@example.com' } });
  assert.equal(res.statusCode, 302);
  const report = await one('SELECT * FROM reports');
  assert.equal(report.name, 'Monthly for CRR');
  assert.equal(report.share_token, null, 'a new report has no live link: the address is hashed and shown once (migration 253)');
  const widgets = typeof report.widgets === 'string' ? JSON.parse(report.widgets) : report.widgets;
  assert.deepEqual(widgets, ['seo/dashboard', 'ai/visibility', 'traffic/audience-overlap', 'bogus/key']);
  const job = await one('SELECT type, state, run_after FROM jobs WHERE type = "report_email"');
  assert.ok(job && job.state === 'queued');
  assert.ok(new Date(job.run_after).getTime() > Date.now() + 6 * 86400 * 1000);

  res = await browserRequest(app, { method: 'POST', url: `/x/reports/${report.id}/rotate-token`, headers: { cookie } });
  assert.equal(res.statusCode, 302);
  const live = new URL(res.headers.location, 'http://x').searchParams.get('new_link');
  assert.match(live, /^[A-Za-z0-9_-]{48}$/);
  assert.equal((await one('SELECT share_token FROM reports')).share_token, null);
  res = await app.inject({ method: 'GET', url: `/reports/share/${live}` }); // no cookie
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /Monthly for CRR/);
  assert.match(res.body, /Dashboard/);
  assert.match(res.body, /Visibility Overview/);
  assert.match(res.body, /clickstream/); // overlap widget says what it cannot do
  assert.doesNotMatch(res.body, /class="rail"/); // no app shell
  assert.match(res.body, /@media print/);
  res = await app.inject({ method: 'GET', url: '/reports/share/nope' });
  assert.equal(res.statusCode, 404);

  const mine = await app.inject({ method: 'GET', url: '/reports/my-reports', headers: { cookie } });
  assert.equal(mine.statusCode, 200);
  assert.match(mine.body, new RegExp(`live link ends ${live.slice(-6)}`));
  assert.ok(!mine.body.includes(live), 'My Reports holds no working address');
  const sched = await app.inject({ method: 'GET', url: '/reports/schedules', headers: { cookie } });
  assert.equal(sched.statusCode, 200);
  assert.match(sched.body, /SMTP_HOST/);
  const tpl = await app.inject({ method: 'GET', url: `/reports/create?template=${TEMPLATES[1].key}`, headers: { cookie } });
  assert.match(tpl.body, /value="ai\/visibility" checked/);

  res = await browserRequest(app, { method: 'POST', url: `/x/reports/${report.id}/delete`, headers: { cookie } });
  assert.equal(res.statusCode, 302);
  res = await app.inject({ method: 'GET', url: `/reports/share/${live}` });
  assert.equal(res.statusCode, 404);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM jobs WHERE type = "report_email" AND state = "queued"')).n), 0);
});

test('report_email job: no SMTP -> reason recorded and weekly re-queued; with a fake sender -> sent', async () => {
  const { project } = await signupWithProject();
  const ws = await one('SELECT id FROM workspaces');
  await q('INSERT INTO reports (workspace_id, project_id, name, widgets, share_token, schedule, recipient) VALUES (?, ?, "Weekly", ?, "tok", "weekly", "c@example.com")', [ws.id, project.id, JSON.stringify(['seo/dashboard'])]);
  const report = await one('SELECT * FROM reports');
  const { enqueue } = await import('../src/jobs.js');
  await enqueue('report_email', { key: `report:${report.id}`, reportId: report.id }, { workspaceId: ws.id });
  let s = await tick();
  assert.equal(s.requeued, 1);
  let job = await one('SELECT payload FROM jobs');
  let payload = typeof job.payload === 'string' ? JSON.parse(job.payload) : job.payload;
  assert.match(payload.last.reason, /SMTP_HOST/);
  const sent = [];
  reportJob.deps.mail = { isConfigured: () => true, sendMail: async (m) => { sent.push(m); return { sent: true }; } };
  await q('UPDATE jobs SET run_after = NOW()');
  s = await tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'c@example.com');
  assert.match(sent[0].html, /Weekly/);
  assert.match(sent[0].html, /Dashboard/);
  assert.ok((await one('SELECT last_sent_at FROM reports')).last_sent_at);
  reportJob.deps.mail = undefined;
});

test('mail.js speaks SMTP (EHLO / AUTH LOGIN / MAIL FROM / RCPT / DATA / QUIT) against a local fake server', async () => {
  const log = [];
  let data = '';
  const server = net.createServer((sock) => {
    sock.write('220 fake ESMTP\r\n');
    let inData = false;
    sock.on('data', (d) => {
      const s = d.toString('utf8');
      if (inData) { data += s; if (data.includes('\r\n.\r\n')) { inData = false; sock.write('250 queued as 1\r\n'); } return; }
      for (const line of s.split('\r\n').filter(Boolean)) {
        log.push(line);
        if (line.startsWith('EHLO')) sock.write('250-fake\r\n250 AUTH LOGIN PLAIN\r\n');
        else if (line === 'AUTH LOGIN') sock.write('334 VXNlcm5hbWU6\r\n');
        else if (line === Buffer.from('user@example.com').toString('base64')) sock.write('334 UGFzc3dvcmQ6\r\n');
        else if (line === Buffer.from('secret').toString('base64')) sock.write('235 ok\r\n');
        else if (line.startsWith('MAIL FROM') || line.startsWith('RCPT TO')) sock.write('250 ok\r\n');
        else if (line === 'DATA') { inData = true; sock.write('354 go\r\n'); }
        else if (line === 'QUIT') { sock.write('221 bye\r\n'); sock.end(); }
        else sock.write('500 what\r\n');
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const res = await mail.sendMail({ to: 'to@example.com', subject: 'Hi there', text: 'line1\n.leading dot\nline3' }, { smtp: { host: '127.0.0.1', port, user: 'user@example.com', pass: 'secret', from: 'from@example.com' }, starttls: false });
  server.close();
  assert.equal(res.sent, true, res.reason);
  assert.ok(log.some((l) => l === 'MAIL FROM:<from@example.com>'));
  assert.ok(log.some((l) => l === 'RCPT TO:<to@example.com>'));
  assert.match(data, /Subject: Hi there/);
  assert.match(data, /\r\n\.\.leading dot/); // dot-stuffed
  // not configured -> honest reason, no throw
  const off = await mail.sendMail({ to: 'x@example.com', subject: 'x', text: 'x' });
  assert.equal(off.sent, false);
  assert.match(off.reason, /SMTP_HOST/);
});
