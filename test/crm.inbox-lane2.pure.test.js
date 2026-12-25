// test/crm.inbox-lane2.pure.test.js - no database, no network. GHL parity lane 2 (Conversations): response-time SLA rules,
// saved-view filter cleaning, and the validation of everything the public website chat widget accepts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
const sla = await import('../src/crm/sla-rules.js');
const views = await import('../src/crm/view-rules.js');
const chat = await import('../src/crm/chat-rules.js');
const { widgetScript } = await import('../src/crm/chat-widget-script.js');

const ON = { enabled: true, first_response_minutes: 60, due_soon_minutes: 15 };

test('sla: a thread is on track, due soon, then overdue, exactly on the minute lines', () => {
  assert.equal(sla.slaState(0, ON).state, 'on_track');
  assert.equal(sla.slaState(44 * 60 + 59, ON).state, 'on_track');
  assert.equal(sla.slaState(45 * 60, ON).state, 'due_soon', 'the warning starts at target minus the window');
  assert.equal(sla.slaState(59 * 60 + 59, ON).state, 'due_soon');
  assert.equal(sla.slaState(60 * 60, ON).state, 'overdue', 'exactly at the target is overdue');
  assert.equal(sla.slaState(90 * 60, ON).minutes_left, -30);
  assert.equal(sla.slaState(10 * 60, ON).minutes_left, 50);
});

test('sla: nothing to show when the SLA is off, nothing awaits, or the age is not a number', () => {
  assert.equal(sla.slaState(5000, { ...ON, enabled: false }), null);
  assert.equal(sla.slaState(null, ON), null);
  assert.equal(sla.slaState(undefined, ON), null);
  assert.equal(sla.slaState('abc', ON), null);
  assert.equal(sla.slaState(-50, ON).state, 'on_track', 'a negative age (clock skew) counts as zero');
  assert.equal(sla.slaState(100, null), null);
});

test('sla settings: bounds are enforced and missing fields keep what is saved', () => {
  assert.deepEqual(sla.normalizeSla({ enabled: '1', first_response_minutes: '30', due_soon_minutes: '5' }).value, { enabled: true, first_response_minutes: 30, due_soon_minutes: 5 });
  assert.match(sla.normalizeSla({ first_response_minutes: '0' }).error, /1 to 10080/);
  assert.match(sla.normalizeSla({ first_response_minutes: '10081' }).error, /1 to 10080/);
  assert.match(sla.normalizeSla({ first_response_minutes: '1.5' }).error, /1 to 10080/);
  assert.match(sla.normalizeSla({ first_response_minutes: 'soon' }).error, /1 to 10080/);
  assert.match(sla.normalizeSla({ first_response_minutes: '30', due_soon_minutes: '30' }).error, /shorter than the target/, 'the window must be shorter than the target');
  assert.match(sla.normalizeSla({ due_soon_minutes: '-1' }).error, /shorter than the target/);
  const kept = sla.normalizeSla({ enabled: '0' }, { enabled: true, first_response_minutes: 120, due_soon_minutes: 20 }).value;
  assert.deepEqual(kept, { enabled: false, first_response_minutes: 120, due_soon_minutes: 20 });
  assert.equal(sla.normalizeSla({}).value.enabled, false, 'off by default');
});

test('sla filters: SQL is empty when off, and always names the workspace in its subqueries', () => {
  assert.equal(sla.slaFilterSql(ON, ''), '');
  assert.equal(sla.slaFilterSql({ ...ON, enabled: false }, 'overdue'), ' AND 1=0', 'asking for overdue with the SLA off finds nothing');
  assert.match(sla.slaFilterSql(ON, 'overdue'), />= 3600$/);
  assert.match(sla.slaFilterSql(ON, 'due_soon'), />= 2700 AND[\s\S]*< 3600$/);
  assert.match(sla.AWAITING_AGE_SQL, /mi\.workspace_id=v\.workspace_id/);
  assert.match(sla.AWAITING_AGE_SQL, /mo\.workspace_id=v\.workspace_id/);
});

test('sla pairing: a reply is a message that went out; drafts, blocked, queued and notes do not answer anyone', () => {
  const t = (min) => new Date(Date.UTC(2026, 9, 19, 12, min));
  const rows = [
    { conversation_id: 1, id: 1, direction: 'inbound', status: 'received', at: t(0) },
    { conversation_id: 1, id: 2, direction: 'outbound', status: 'draft', at: t(5) },
    { conversation_id: 1, id: 3, direction: 'outbound', status: 'blocked', at: t(6) },
    { conversation_id: 1, id: 4, direction: 'outbound', status: 'queued', at: t(7) },
    { conversation_id: 1, id: 5, direction: 'inbound', status: 'received', at: t(10) },
    { conversation_id: 1, id: 6, direction: 'outbound', status: 'sent', at: t(30) },
    { conversation_id: 1, id: 7, direction: 'inbound', status: 'received', at: t(100) },
    { conversation_id: 2, id: 8, direction: 'inbound', status: 'received', at: t(0) },
    { conversation_id: 2, id: 9, direction: 'outbound', status: 'logged', at: t(2) },
    { conversation_id: 3, id: 10, direction: 'outbound', status: 'sent', at: t(1) },
  ];
  const { responses, open } = sla.pairResponses(rows.reverse());
  assert.equal(responses.length, 2);
  assert.equal(responses.find((r) => r.conversation_id === 1).seconds, 30 * 60, 'the clock runs from the FIRST unanswered message, not the second');
  assert.equal(responses.find((r) => r.conversation_id === 2).seconds, 120, 'a logged copy of staff mail counts');
  assert.deepEqual(open.map((o) => o.conversation_id), [1], 'conversation 1 has a new unanswered message; 3 only ever had staff speaking');
});

test('sla summary: average, median, share inside the target, and the waiting counts', () => {
  const responses = [{ seconds: 600 }, { seconds: 1800 }, { seconds: 7200 }, { seconds: 3600 }];
  const s = sla.summarize(responses, [100, 46 * 60, 61 * 60, 4000], ON);
  assert.equal(s.responded, 4); assert.equal(s.avg_seconds, 3300); assert.equal(s.median_seconds, 2700);
  assert.equal(s.within_target, 3, 'exactly at the target still counts as met'); assert.equal(s.within_target_pct, 75);
  assert.deepEqual([s.open_on_track, s.open_due_soon, s.open_overdue, s.awaiting], [1, 1, 2, 4]);
  const none = sla.summarize([], [], ON);
  assert.equal(none.avg_seconds, null); assert.equal(none.within_target_pct, null);
  assert.equal(sla.summarize(responses, [5000], { ...ON, enabled: false }).within_target, null, 'no target means no met-or-missed count');
  assert.equal(sla.humanDuration(45), '45s'); assert.equal(sla.humanDuration(600), '10 min'); assert.equal(sla.humanDuration(7200), '2 h'); assert.equal(sla.humanDuration(null), 'n/a');
});

test('views: only known filters survive, junk is dropped, stored JSON that is damaged falls back to All', () => {
  assert.deepEqual(views.cleanFilters({ filter: 'unread', channel: 'sms', assigned: 'me', tag: '  Hot Lead ', sla: 'overdue', search: ' roof ', evil: 'x', __proto__: { a: 1 } }),
    { filter: 'unread', channel: 'sms', assigned: 'me', tag: 'hot lead', sla: 'overdue', search: 'roof' });
  assert.deepEqual(views.cleanFilters({ filter: 'bogus', channel: 'fax', assigned: "1; DROP TABLE users", sla: 'never' }), { filter: 'all' });
  assert.equal(views.cleanFilters({ assigned: '42' }).assigned, '42');
  assert.equal(views.cleanFilters({ assigned: '0' }).assigned, undefined);
  assert.equal(views.cleanFilters({ channel: 'chat' }).channel, 'chat');
  assert.equal(views.cleanFilters({ tag: 't'.repeat(80) }).tag.length, 50);
  assert.equal(views.cleanFilters({ search: ['a'] }).search, undefined, 'a non-string never reaches a LIKE');
  assert.deepEqual(views.parseStoredFilters('{not json'), { filter: 'all' });
  assert.deepEqual(views.parseStoredFilters('[1,2]'), { filter: 'all' });
  assert.deepEqual(views.parseStoredFilters(null), { filter: 'all' });
  assert.equal(views.describeFilters({ filter: 'unread', channel: 'chat', assigned: 'none', tag: 'hot', sla: 'due_soon' }), 'Unread, Chat, unassigned, tag: hot, due soon');
});

test('views: the owner or a workspace admin may change a view, nobody else', () => {
  assert.equal(views.canEditView({ owner_user_id: 5 }, 5, 'member'), true);
  assert.equal(views.canEditView({ owner_user_id: 5 }, 6, 'member'), false);
  assert.equal(views.canEditView({ owner_user_id: 5 }, 6, 'viewer'), false);
  assert.equal(views.canEditView({ owner_user_id: 5 }, 6, 'admin'), true);
  assert.equal(views.canEditView({ owner_user_id: 5 }, 6, 'owner'), true);
});

test('chat input: messages, names, emails and phones are bounded and cleaned', () => {
  assert.equal(chat.cleanMessage('  Hello\u0000 there  ').value, 'Hello there');
  assert.equal(chat.cleanMessage('a\r\n\n\n\n\nb').value, 'a\n\nb');
  assert.ok(chat.cleanMessage('').error); assert.ok(chat.cleanMessage('   ').error); assert.ok(chat.cleanMessage(null).error); assert.ok(chat.cleanMessage(['x']).error); assert.ok(chat.cleanMessage({}).error);
  assert.equal(chat.cleanMessage('x'.repeat(2000)).value.length, 2000); assert.ok(chat.cleanMessage('x'.repeat(2001)).error);
  assert.equal(chat.cleanName('<b>Sam</b>  Lee').value, 'bSam/b Lee');
  assert.ok(!chat.cleanName('<script>').value.includes('<'));
  assert.ok(chat.cleanName('n'.repeat(81)).error); assert.ok(chat.cleanName(5).error); assert.equal(chat.cleanName(undefined).value, '');
  assert.equal(chat.cleanEmail(' Sam@Example.COM ').value, 'sam@example.com');
  for (const bad of ['nope', 'a@b', 'a b@c.com', '<x>@c.com', 'a@@c.com', 'a@c.com\nBcc: x@y.com']) assert.ok(chat.cleanEmail(bad).error, bad);
  assert.equal(chat.cleanEmail('').value, ''); assert.ok(chat.cleanEmail(7).error);
  assert.equal(chat.cleanPhone('(859) 555-0123').value, '(859) 555-0123');
  for (const bad of ['abc', '12', '123456789012345678901234567890', '555-0123; DROP']) assert.ok(chat.cleanPhone(bad).error, bad);
});

test('chat input: the page URL keeps origin and path only, so no query or fragment data is stored', () => {
  assert.equal(chat.cleanPage('https://site.example/pricing?email=a@b.com&x=1#frag'), 'https://site.example/pricing');
  assert.equal(chat.cleanPage('javascript:alert(1)'), '');
  assert.equal(chat.cleanPage('not a url'), '');
  assert.equal(chat.cleanPage(42), '');
  assert.ok(chat.cleanPage(`https://site.example/${'a'.repeat(400)}`).length <= 200);
});

test('chat settings: color, greeting and the list of sites allowed to embed the widget', () => {
  assert.equal(chat.cleanColor('#1F6FEB').value, '#1f6feb');
  for (const bad of ['red', '#12345', '#12345g', 'url(x)', '#1f6feb;x', null]) assert.ok(chat.cleanColor(bad).error, String(bad));
  assert.equal(chat.cleanGreeting('Hi <b>there</b>').value, 'Hi bthere/b');
  assert.ok(chat.cleanGreeting('').error); assert.ok(chat.cleanGreeting('g'.repeat(201)).error);
  assert.deepEqual(chat.parseOrigins('Example.com, https://www.example.com/path?x=1  localhost:3000').value, ['example.com', 'www.example.com', 'localhost:3000']);
  assert.deepEqual(chat.parseOrigins('').value, []);
  for (const bad of ['not a host!', 'http://', 'exa mple', '-bad.com', 'a..com', 'javascript:alert(1)']) assert.ok(chat.parseOrigins(bad).error, bad);
  assert.ok(chat.parseOrigins(Array.from({ length: 11 }, (_, i) => `s${i}.example.com`).join(',')).error);
});

test('chat origin check: no list means any site; a list means only those hosts, and a missing or null Origin is refused', () => {
  assert.equal(chat.originAllowed('', undefined), true);
  assert.equal(chat.originAllowed('', 'https://anything.example'), true);
  assert.equal(chat.originAllowed('good.example,www.good.example', 'https://good.example'), true);
  assert.equal(chat.originAllowed('good.example', 'https://www.good.example'), false, 'a subdomain is a different site');
  assert.equal(chat.originAllowed('good.example', 'https://good.example.evil.example'), false);
  assert.equal(chat.originAllowed('good.example', 'https://evil.example/good.example'), false);
  assert.equal(chat.originAllowed('good.example', undefined), false);
  assert.equal(chat.originAllowed('good.example', 'null'), false);
  assert.equal(chat.originAllowed('good.example', 'garbage'), false);
  assert.equal(chat.originAllowed('localhost:3000', 'http://localhost:3000'), true);
});

test('chat script: valid JavaScript, text added with textContent, no way for a saved greeting to close the script tag', async () => {
  const js = widgetScript({ token: 'a'.repeat(32), greeting: 'Hi </script><img src=x onerror=alert(1)>', color: '#112233' });
  assert.ok(!js.includes('</script'), 'less-than is escaped inside the embedded JSON');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/.test(js), 'visitor and staff text never goes in as HTML');
  assert.match(js, /textContent/);
  assert.ok(!/location\.(search|hash)|document\.cookie/.test(js), 'the widget reads neither the query string nor cookies');
  assert.match(js, /credentials: 'omit'/, 'no cookies are sent to the app');
  assert.doesNotThrow(() => new vm.Script(js), 'the generated script parses');
  assert.ok(js.includes('\\u003c/script>'));
  assert.ok(!js.includes('?visitor') && !/\/wc\/'\s*\+[^;]*visitor/.test(js), 'the visitor secret is not put in a URL');
});
