// Roofr L5 RX-w1-43: the pure parts of Compose from the job (menu, links, the New menu entries, the compose form).
// No database. Fixture names are fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { identity } from '../src/i18n.js';
import { fileURLToPath } from 'node:url';
import ejs from 'ejs';

const jc = await import('../src/field/job-compose.js');
const jd = await import('../src/field/job-drawer.js');

test('compose kinds map to the CRM channels; unknown kinds are ignored', () => {
  assert.deepEqual(Object.keys(jc.COMPOSE_KINDS), ['email', 'email_template', 'text', 'text_template']);
  assert.equal(jc.COMPOSE_KINDS.email_template.channel, 'email'); assert.equal(jc.COMPOSE_KINDS.text.channel, 'sms');
  assert.equal(jc.cleanComposeKind('Email_Template'), 'email_template');
  assert.equal(jc.cleanComposeKind('constructor'), ''); assert.equal(jc.cleanComposeKind('<b>'), ''); assert.equal(jc.cleanComposeKind(null), '');
});

test('composeHref: ids and words only, a plain query string', () => {
  assert.equal(jc.composeHref(4, 12, 'text_template'), '/field/job?project=4&job=12&tab=inbox&compose=text_template#job-compose');
});

test('composeMenu: four compose choices and the note; text choices only when texting is set up; nothing to send without the CRM write scope', () => {
  const base = { projectId: 4, jobId: 12, canSend: true, canNote: true };
  assert.deepEqual(jc.composeMenu({ ...base, texting: true }).map((m) => m.label), ['Email from scratch', 'Email from template', 'Text from scratch', 'Text from template', 'Internal note']);
  assert.deepEqual(jc.composeMenu({ ...base, texting: false }).map((m) => m.label), ['Email from scratch', 'Email from template', 'Internal note']);
  assert.deepEqual(jc.composeMenu({ ...base, canSend: false, texting: true }).map((m) => m.label), ['Internal note'], 'a viewer gets no compose choice');
  assert.deepEqual(jc.composeMenu({ ...base, canSend: false, canNote: false, texting: true }), []);
  assert.ok(jc.composeMenu({ ...base, texting: true }).every((m) => !/[<>"]/.test(m.href)));
});

test('newMenuItems: New email always, New text only when texting is set up, none without send rights', () => {
  assert.deepEqual(jc.newMenuItems({ projectId: 4, jobId: 12, canSend: true, texting: true }).map((m) => m.label), ['New email', 'New text']);
  assert.deepEqual(jc.newMenuItems({ projectId: 4, jobId: 12, canSend: true, texting: false }).map((m) => m.label), ['New email']);
  assert.deepEqual(jc.newMenuItems({ projectId: 4, jobId: 12, canSend: false, texting: true }), []);
});

test('the drawer New menu carries the two message entries after Internal note', () => {
  const messages = jc.newMenuItems({ projectId: 4, jobId: 12, canSend: true, texting: true });
  const keys = jd.jobNewMenu(4, 12, { messages }).map((m) => m.key);
  assert.ok(keys.indexOf('email') === keys.indexOf('note') + 1 && keys.includes('text'));
  assert.ok(!jd.jobNewMenu(4, 12, {}).some((m) => m.key === 'email' || m.key === 'text'));
  assert.ok(!jd.jobNewMenu(4, 12, { jobs_edit: false, messages: [] }).some((m) => m.key === 'email'));
});

const render = (x) => ejs.renderFile(fileURLToPath(new URL('../views/partials/field-job-inbox.ejs', import.meta.url)), { tr: identity, x, j: { id: 12, job_code: 'J-12' }, pid: 4 });
const inbox = { visible: true, tab: '', counts: { all: 0, emails: 0, texts: 0 }, rows: [] };
const compose = (kind, texting = true) => ({
  can_send: true, texting, kind,
  menu: jc.composeMenu({ projectId: 4, jobId: 12, canSend: true, canNote: true, texting }),
  contacts: [{ id: 7, name: 'Pat <b>Lee</b>', has_email: true, has_phone: false }],
});
const x = (c) => ({ tab: 'inbox', job_inbox: inbox, job_inbox_tabs: [['', 'All']], job_compose: c });

test('inbox partial: Compose menu with its choices, escaped, and no form until a choice is made', async () => {
  const html = await render(x(compose('')));
  assert.match(html, />Compose</); assert.match(html, /Email from template/); assert.match(html, /Text from scratch/); assert.match(html, /Internal note/);
  assert.match(html, /href="\/field\/job\?project=4&amp;job=12&amp;tab=inbox&amp;compose=email#job-compose"/, '& is escaped in the link');
  assert.ok(!/name="contact_id"/.test(html));
});

test('inbox partial: a text choice shows only the job contacts, posts to the CRM inbox open action with the job id, and escapes the name', async () => {
  const html = await render(x(compose('text_template')));
  assert.match(html, /<form method="post" action="\/crm\/conversations"/);
  assert.match(html, /name="action" value="open"/); assert.match(html, /name="job" value="12"/); assert.match(html, /name="channel" value="sms"/); assert.match(html, /name="tpl" value="1"/);
  assert.match(html, /<option value="7">Pat &lt;b&gt;Lee&lt;\/b&gt; \(no mobile number\)<\/option>/);
  assert.ok(!html.includes('<b>Lee'));
  assert.ok(!/name="(body|subject)"/.test(html), 'no message text is collected or posted from the job page');
});

test('inbox partial: texting off hides the text choices; no send rights shows no compose at all', async () => {
  const off = await render(x(compose('', false)));
  assert.ok(!/Text from/.test(off)); assert.match(off, /Email from scratch/);
  const none = await render(x({ can_send: false, texting: true, kind: '', menu: [], contacts: [] }));
  assert.ok(!/>Compose</.test(none) && !/job-compose/.test(none));
});

test('inbox partial: a job with no reachable contact says so instead of a form', async () => {
  const html = await render(x({ ...compose('email'), contacts: [] }));
  assert.match(html, /no contact you can message/); assert.ok(!/name="contact_id"/.test(html));
});
