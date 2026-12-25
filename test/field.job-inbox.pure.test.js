// Roofr L5 RX-w1-55 / RX-w5-26: the pure parts of the job Inbox tab and of the email/text entries in the job thread.
// No database. Fixture names are fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { identity } from '../src/i18n.js';
import { fileURLToPath } from 'node:url';
import ejs from 'ejs';

const jobInbox = await import('../src/field/job-inbox.js');
const thread = await import('../src/field/job-thread.js');

test('preview: one line, shortened, never throws on odd input', () => {
  assert.equal(jobInbox.preview('  a\n\n b\t c  '), 'a b c');
  assert.equal(jobInbox.preview('x'.repeat(500)).length, 160);
  assert.ok(jobInbox.preview('x'.repeat(500)).endsWith('…'));
  assert.equal(jobInbox.preview(null), ''); assert.equal(jobInbox.preview(undefined), '');
  assert.equal(jobInbox.preview('<b>hi</b>'), '<b>hi</b>', 'the text is kept as is; the view escapes it');
});

test('tabs map to the same channels as the CRM inbox job filter', () => {
  assert.deepEqual(jobInbox.tabChannels('emails'), ['email']);
  assert.deepEqual(jobInbox.tabChannels('texts'), ['sms']);
  assert.deepEqual([...jobInbox.tabChannels('')].sort(), ['email', 'sms']);
  assert.deepEqual([...jobInbox.tabChannels('bogus')].sort(), ['email', 'sms'], 'an unknown tab means All');
  assert.deepEqual(jobInbox.INBOX_TABS.map((t) => t[1]), ['All', 'Emails', 'Texts']);
});

test('inboxHref: ids only, kind whitelisted, nothing else in the URL', () => {
  assert.equal(jobInbox.inboxHref(4, 9), '/crm/conversations?project=4&c=9');
  assert.equal(jobInbox.inboxHref(4, 9, { job: 12, kind: 'texts' }), '/crm/conversations?project=4&c=9&job=12&kind=texts');
  assert.equal(jobInbox.inboxHref(4, 9, { kind: 'evil&x=1' }), '/crm/conversations?project=4&c=9');
});

test('whenEt: Eastern time label, empty for no date', () => {
  assert.equal(jobInbox.whenEt('2026-11-20 15:00:00'.replace(' ', 'T') + 'Z'), '2026-11-20 10:00');
  assert.equal(jobInbox.whenEt(null), ''); assert.equal(jobInbox.whenEt('nope'), '');
});

test('mergeThread: email and text messages join the log and photo comments newest first, with direction and an inbox link', () => {
  const items = thread.mergeThread(
    [{ id: 1, kind: 'note', said: 'Call first', created_at: '2026-10-01 09:00:00' }],
    [{ id: 9, photo_id: 5, author: '7', body: 'Nice', created_at: '2026-10-02 12:00:00' }],
    {
      names: new Map([['7', 'Ann']]), projectId: 4, jobId: 12,
      messages: [
        { id: 30, conversation_id: 8, channel: 'email', direction: 'inbound', subject: 'Roof leak', body: 'It drips', status: 'received', created_at: '2026-10-03 10:00:00', contact_name: 'Pat Fake' },
        { id: 31, conversation_id: 9, channel: 'sms', direction: 'outbound', subject: '', body: 'On our way', status: 'sent', created_at: '2026-10-04 10:00:00', contact_name: 'Pat Fake' },
      ],
    });
  assert.deepEqual(items.map((i) => i.type), ['sms', 'email', 'photo_comment', 'note']);
  const [sms, email] = items;
  assert.equal(sms.label, 'Text'); assert.equal(sms.direction, 'outbound'); assert.equal(sms.direction_label, 'Sent'); assert.equal(sms.text, 'On our way');
  assert.equal(email.label, 'Email'); assert.equal(email.direction_label, 'Received'); assert.equal(email.text, 'Roof leak — It drips');
  assert.equal(email.message_href, '/crm/conversations?project=4&c=8&job=12');
  assert.equal(email.author, 'Pat Fake');
});

test('mergeThread: the money mask applies to message text, long text is shortened, HTML is kept raw for the view to escape', () => {
  const items = thread.mergeThread([], [], {
    projectId: 1, jobId: 2, mask: (s) => s.replace(/\$[\d,]+/g, '$—'),
    messages: [{ id: 1, conversation_id: 1, channel: 'email', direction: 'inbound', subject: '', body: `<script>x</script> $1,250 ${'y'.repeat(900)}`, created_at: '2026-10-03 10:00:00' }],
  });
  assert.ok(items[0].text.length <= 400);
  assert.ok(!items[0].text.includes('1,250'));
  assert.ok(items[0].text.startsWith('<script>x</script>'));
});

test('mergeThread without messages is unchanged', () => {
  const items = thread.mergeThread([{ id: 1, kind: 'new_job', said: 'New job', created_at: '2026-10-01 09:00:00' }], []);
  assert.deepEqual(items.map((i) => i.type), ['log']);
  assert.equal(thread.THREAD_LABELS.email, 'Email'); assert.equal(thread.THREAD_LABELS.sms, 'Text');
});

const render = (x) => ejs.renderFile(fileURLToPath(new URL('../views/partials/field-job-inbox.ejs', import.meta.url)), { tr: identity, x, j: { id: 12, job_code: 'J-12' }, pid: 4 });
const baseX = (rows, tab = '') => ({ tab: 'inbox', job_inbox_tabs: jobInbox.INBOX_TABS, job_inbox: { visible: true, tab, counts: { all: rows.length, emails: 1, texts: 0 }, rows } });

test('partial: rows print escaped, links use &amp;, the tabs are plain links, nothing posts', async () => {
  const html = await render(baseX([{ id: 8, channel: 'email', channel_label: 'Email', status: 'open', contact_name: '<i>Pat</i>', direction: 'inbound', direction_label: 'Received', preview: '<script>alert(1)</script>', when_et: '2026-11-20 10:00', message_count: 2, href: '/crm/conversations?project=4&c=8&job=12' }]));
  assert.ok(!html.includes('<script>alert'), html);
  assert.ok(!html.includes('<i>Pat</i>'));
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /href="\/crm\/conversations\?project=4&amp;c=8&amp;job=12"/);
  assert.match(html, /href="\/field\/job\?project=4&amp;job=12&amp;tab=inbox&amp;inbox=emails"/);
  assert.match(html, /aria-label="Message type"/); assert.match(html, />Received</);
  assert.ok(!/<form/.test(html));
});

test('partial: empty states and a job this login may not see', async () => {
  assert.match(await render(baseX([], 'texts')), /No text conversations/);
  assert.match(await render(baseX([], 'emails')), /No email conversations/);
  assert.match(await render({ tab: 'inbox', job_inbox_tabs: jobInbox.INBOX_TABS, job_inbox: { visible: false, tab: '', counts: { all: 0, emails: 0, texts: 0 }, rows: [] } }), /Nothing to show/);
  assert.equal((await render({ tab: 'overview', job_inbox: null })).trim(), '', 'other tabs print nothing');
});
