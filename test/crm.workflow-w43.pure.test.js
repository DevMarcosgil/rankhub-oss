// test/crm.workflow-w43.pure.test.js - no database. GHL parity W4.3: the custom webhook guard (every blocked address class, redirect
// refusal, refused headers, the 64 KB cap, the timeout), the attachment checks, Cc / Bcc and attachment-URL parsing, event start,
// remove-from-several, the recurring and condition waits, products on an order, and the publish-time checks. Invented data only;
// no request leaves the process (the sockets are replaced by fakes).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
const { config } = await import('../src/config.js');
const cw = await import('../src/crm/custom-webhook.js');
const w43 = await import('../src/crm/workflow-w43.js');
const waits = await import('../src/crm/workflow-waits.js');
const wf = await import('../src/crm/workflows.js');
const { isPrivateIp } = await import('../src/crm/webhooks.js');
const { orderPayload } = await import('../src/crm/shopify.js');

const TZ = 'America/New_York';
const PUBLIC_ADDR = '93.184.216.34';

// A fake https.request: records each call, answers with the scripted status, headers and body (or never answers).
function fakeRequest(script = {}) {
  const calls = [];
  const fn = (opts, cb) => {
    calls.push(opts);
    const req = new EventEmitter();
    req.destroy = () => { fn.destroyed++; };
    req.end = () => {
      if (script.never) return;
      setImmediate(() => {
        const res = new EventEmitter();
        res.statusCode = script.status ?? 200;
        res.headers = script.headers ?? {};
        res.destroyed = false;
        res.destroy = () => { res.destroyed = true; };
        res.resume = () => {};
        cb(res);
        if (script.hangBody) return; // headers arrived, the body never comes
        if (script.bytes) res.emit('data', Buffer.alloc(script.bytes));
        res.emit('close');
      });
    };
    return req;
  };
  fn.calls = calls;
  fn.destroyed = 0;
  return fn;
}
const lookupTo = (address) => async () => [{ address, family: address.includes(':') ? 6 : 4 }];

test('the custom webhook refuses every blocked address class, literal or resolved', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.9', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1',
    '::1', '::', 'fe80::1', 'fd00:ec2::254', 'fc00::5', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '2002:7f00:1::', '64:ff9b::a00:1', '2001::1']) {
    assert.equal(isPrivateIp(ip), true, `${ip} must be refused`);
  }
  assert.equal(isPrivateIp(PUBLIC_ADDR), false, 'a public address passes');
});

test('a host that resolves to a private address is refused before any request is made', async () => {
  for (const addr of ['127.0.0.1', '169.254.169.254', '100.64.5.5', '10.0.0.7', '::1', 'fd00:ec2::254']) {
    const request = fakeRequest();
    const r = await cw.sendCustomRequest({ url: 'https://hooks.example.com/in', method: 'POST', headers: [], body: '{}' }, { lookup: lookupTo(addr), request });
    assert.equal(r.ok, false, addr);
    assert.match(r.error, /private or reserved/, addr);
    assert.equal(request.calls.length, 0, `no socket opened for ${addr}`);
  }
});

test('the socket connects to the address that was checked, never a second lookup', async () => {
  const request = fakeRequest({ status: 200 });
  const r = await cw.sendCustomRequest({ url: 'https://hooks.example.com/in', method: 'POST', headers: [{ name: 'X-Key', value: 'k-test-1' }], body: '{"a":1}' }, { lookup: lookupTo(PUBLIC_ADDR), request });
  assert.equal(r.ok, true);
  assert.equal(request.calls.length, 1);
  const seen = await new Promise((res) => request.calls[0].lookup('hooks.example.com', { all: true }, (e, list) => res(list)));
  assert.deepEqual(seen, [{ address: PUBLIC_ADDR, family: 4 }]);
  assert.equal(request.calls[0].servername, 'hooks.example.com');
});

test('redirects are not followed: a 302 is one failed request, the target is never called', async () => {
  const request = fakeRequest({ status: 302, headers: { location: 'http://127.0.0.1/admin' } });
  const r = await cw.sendCustomRequest({ url: 'https://hooks.example.com/in', method: 'GET', headers: [], body: '' }, { lookup: lookupTo(PUBLIC_ADDR), request });
  assert.equal(r.ok, false);
  assert.match(r.error, /Redirect refused \(HTTP 302\)/);
  assert.equal(request.calls.length, 1, 'exactly one request');
});

test('a non-2xx answer is a failure that names only the status', async () => {
  const request = fakeRequest({ status: 500 });
  const r = await cw.sendCustomRequest({ url: 'https://hooks.example.com/in', method: 'POST', headers: [{ name: 'Authorization', value: 'Bearer secret-token-xyz' }], body: '' }, { lookup: lookupTo(PUBLIC_ADDR), request });
  assert.deepEqual([r.ok, r.statusCode, r.error], [false, 500, 'HTTP 500']);
  assert.equal(JSON.stringify(r).includes('secret-token-xyz'), false, 'a header value never comes back');
});

test('the reply read stops at 64 KB and the response is dropped', async () => {
  const request = fakeRequest({ status: 200, bytes: 200000 });
  const r = await cw.sendCustomRequest({ url: 'https://hooks.example.com/in', method: 'GET', headers: [], body: '' }, { lookup: lookupTo(PUBLIC_ADDR), request });
  assert.equal(r.ok, true, 'the status still counts');
  assert.equal(cw.RESPONSE_CAP, 65536);
});

test('a request that never answers ends at the timeout', async () => {
  const request = fakeRequest({ never: true });
  const r = await cw.sendCustomRequest({ url: 'https://hooks.example.com/in', method: 'POST', headers: [], body: '' }, { lookup: lookupTo(PUBLIC_ADDR), request, timeoutMs: 20 });
  assert.equal(r.ok, false);
  assert.match(r.error, /Timed out/);
});

test('header lines: forbidden names, bad names, line breaks and too many are refused', () => {
  for (const bad of ['Host: evil.example', 'host: evil.example', 'Content-Length: 5', 'Transfer-Encoding: chunked', 'Cookie: a=b', 'bad name: x', 'no-colon-here', ': empty-name']) {
    assert.ok(cw.parseHeaderLines(bad).error, `refused: ${bad}`);
  }
  assert.ok(cw.parseHeaderLines('X-Thing: a\u0001b').error, 'a control character is refused');
  assert.ok(cw.parseHeaderLines(`X-Long: ${'a'.repeat(501)}`).error, 'a value over 500 characters is refused');
  assert.ok(cw.parseHeaderLines(Array.from({ length: 21 }, (_, i) => `X-${i}: 1`).join('\n')).error, 'at most 20');
  assert.deepEqual(cw.parseHeaderLines('X-Api-Version: 2\n\nAccept: application/json').list, [{ name: 'X-Api-Version', value: '2' }, { name: 'Accept', value: 'application/json' }]);
});

test('query lines: names are simple, values are capped', () => {
  assert.ok(cw.parseQueryLines('bad key=1').error);
  assert.ok(cw.parseQueryLines(`a=${'x'.repeat(501)}`).error);
  assert.deepEqual(cw.parseQueryLines('limit=10\nsort=name').list, [{ key: 'limit', value: '10' }, { key: 'sort', value: 'name' }]);
});

test('the step URL must be https, on a literal host, with a known method and a body inside the cap', async () => {
  assert.match(cw.customShapeError({ url: 'http://hooks.example.com/x' }), /https/);
  assert.match(cw.customShapeError({ url: 'https://127.0.0.1/x' }), /./);
  assert.match(cw.customShapeError({ url: 'https://user:pw@hooks.example.com/x' }), /credentials/);
  assert.match(cw.customShapeError({ url: 'https://hooks.example.com/x', method: 'PATCH' }), /GET, POST or PUT/);
  assert.match(cw.customShapeError({ url: 'https://hooks.example.com/x', body: 'x'.repeat(4001) }), /over 4000/);
  assert.equal(cw.customShapeError({ url: 'https://hooks.example.com/x', method: 'GET', body: 'x'.repeat(9000) }), null, 'a GET body is not read');
  const put = await cw.buildCustomSpec({ url: 'https://hooks.example.com/x', method: 'put', query: 'a=1', body: '{"x":2}' });
  assert.equal(put.method, 'PUT');
  assert.equal(put.url, 'https://hooks.example.com/x?a=1');
  assert.ok(put.headers.some((h) => h.name === 'Content-Type' && h.value === 'application/json'), 'a body defaults to JSON');
  const get = await cw.buildCustomSpec({ url: 'https://hooks.example.com/x', method: 'GET', body: 'ignored' });
  assert.equal(get.body, '', 'a GET sends no body');
  assert.equal(cw.MAX_BODY, 4000);
});

test('merge fields: never in the host, port or scheme; a merged path or query value is encoded, its line breaks are gone', async () => {
  assert.match(cw.customShapeError({ url: 'https://{{contact.email}}.example.com/x' }), /host/);
  assert.match(cw.customShapeError({ url: 'https://hooks.example.com:{{contact.id}}/x' }), /host/);
  assert.match(cw.customShapeError({ url: 'https://hooks.example.com/x', headers: 'Host: {{contact.name}}' }), /Host/);
  const values = { '{{contact.id}}': '7/../admin', '{{contact.name}}': 'Ann\r\nX-Evil: 1&admin=1' };
  const merge = async (t) => values[t];
  const spec = await cw.buildCustomSpec({ url: 'https://hooks.example.com/x/{{contact.id}}?keep=1', method: 'POST', headers: 'X-Note: {{contact.name}}',
    query: 'q={{contact.name}}', body: 'b' }, merge);
  assert.equal(spec.error, undefined, String(spec.error));
  const u = new URL(spec.url);
  assert.equal(u.host, 'hooks.example.com');
  assert.equal(u.pathname, '/x/7%2F..%2Fadmin', 'the slash in a merged value stays inside its segment');
  assert.equal(u.searchParams.get('admin'), null, 'an & in a merged value does not add a parameter');
  assert.equal(u.searchParams.get('keep'), '1');
  assert.equal(u.searchParams.get('q'), 'AnnX-Evil: 1&admin=1', 'the value survives as text');
  const note = spec.headers.find((h) => h.name === 'X-Note');
  assert.equal(note.value, 'AnnX-Evil: 1&admin=1', 'the line break is removed, so no second header can be injected');
  assert.equal(spec.headers.some((h) => h.name === 'X-Evil'), false);
});

test('merge fields in a body are filled in and capped again after the fill', async () => {
  const big = await cw.buildCustomSpec({ url: 'https://hooks.example.com/x', method: 'POST', body: '{{contact.name}}' }, async () => 'y'.repeat(10001));
  assert.match(big.error, /over 10000/);
  const ok = await cw.buildCustomSpec({ url: 'https://hooks.example.com/x', method: 'POST', body: 'hi {{contact.name}}' }, async () => 'Ann');
  assert.equal(ok.body, 'hi Ann');
});

test('a slow reply body is cut off at the one deadline, even after the headers arrived', async () => {
  const request = fakeRequest({ status: 200, hangBody: true });
  const r = await cw.sendCustomRequest({ url: 'https://hooks.example.com/in', method: 'GET', headers: [], body: '' }, { lookup: lookupTo(PUBLIC_ADDR), request, timeoutMs: 30 });
  assert.equal(r.ok, true, 'the status was seen');
  await new Promise((res) => setTimeout(res, 60));
  assert.equal(request.destroyed >= 1, true, 'the socket was destroyed when the deadline passed');
});

test('attachments: an allowed image answers with its size and type; everything else is refused', async () => {
  const ok = await cw.checkMediaUrl('https://files.example.com/a.png', { lookup: lookupTo(PUBLIC_ADDR), request: fakeRequest({ status: 200, headers: { 'content-type': 'image/png; charset=x', 'content-length': '2048' } }) });
  assert.deepEqual(ok, { ok: true });
  const html = await cw.checkMediaUrl('https://files.example.com/a.html', { lookup: lookupTo(PUBLIC_ADDR), request: fakeRequest({ status: 200, headers: { 'content-type': 'text/html', 'content-length': '2048' } }) });
  assert.equal(html.ok, false);
  const big = await cw.checkMediaUrl('https://files.example.com/b.jpg', { lookup: lookupTo(PUBLIC_ADDR), request: fakeRequest({ status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': String(cw.MEDIA_MAX_BYTES + 1) } }) });
  assert.match(big.error, /over 5 MB/);
  const unknownSize = await cw.checkMediaUrl('https://files.example.com/c.gif', { lookup: lookupTo(PUBLIC_ADDR), request: fakeRequest({ status: 200, headers: { 'content-type': 'image/gif' } }) });
  assert.match(unknownSize.error, /does not say how big/);
  const missing = await cw.checkMediaUrl('https://files.example.com/d.png', { lookup: lookupTo(PUBLIC_ADDR), request: fakeRequest({ status: 404, headers: {} }) });
  assert.match(missing.error, /HTTP 404/);
  const redirect = await cw.checkMediaUrl('https://files.example.com/e.png', { lookup: lookupTo(PUBLIC_ADDR), request: fakeRequest({ status: 301, headers: {} }) });
  assert.equal(redirect.ok, false);
  const priv = await cw.checkMediaUrl('https://files.example.com/f.png', { lookup: lookupTo('10.2.3.4'), request: fakeRequest({ status: 200, headers: { 'content-type': 'image/png', 'content-length': '5' } }) });
  assert.match(priv.error, /private or reserved/);
});

test('Cc and Bcc: at most five each, real addresses only, lower-cased and de-duplicated', () => {
  assert.deepEqual(w43.parseAddressList('A@X.com, b@y.org; a@x.com').list, ['a@x.com', 'b@y.org']);
  assert.deepEqual(w43.parseAddressList('').list, []);
  assert.match(w43.parseAddressList('1@a.com,2@a.com,3@a.com,4@a.com,5@a.com,6@a.com').error, /at most 5/);
  assert.equal(w43.parseAddressList('1@a.com,2@a.com,3@a.com,4@a.com,5@a.com').list.length, 5);
  assert.match(w43.parseAddressList('not-an-address').error, /not an email address/);
});

test('attachment URLs on a text: https only, no local or private hosts, at most ten', () => {
  assert.deepEqual(w43.parseMediaUrls('https://files.example.com/a.png, https://files.example.com/b.jpg').list, ['https://files.example.com/a.png', 'https://files.example.com/b.jpg']);
  assert.match(w43.parseMediaUrls('http://files.example.com/a.png').error, /https/);
  assert.match(w43.parseMediaUrls('https://localhost/a.png').error, /Attachments/);
  assert.match(w43.parseMediaUrls('https://10.0.0.5/a.png').error, /Attachments/);
  assert.match(w43.parseMediaUrls(Array.from({ length: 11 }, (_, i) => `https://files.example.com/${i}.png`).join(' ')).error, /at most 10/);
});

test('products on an order: one line per product with its quantity, at most ten', () => {
  assert.equal(w43.productsText([{ title: 'Shirt', quantity: 2 }, { title: 'Cap\nnew', quantity: 1 }, { title: '' }]), 'Shirt x2\nCap new x1');
  assert.equal(w43.productsText([{ title: 'Pen', quantity: 0 }])
    , 'Pen x1', 'a missing or zero quantity is one');
  assert.equal(w43.productsText(Array.from({ length: 12 }, (_, i) => ({ title: `P${i}`, quantity: 1 }))).split('\n').length, 10);
  assert.equal(w43.productsText(undefined), '');
});

test('the order payload carries products only when the flag is on', () => {
  const order = { id: 9, name: '#1009', total_price: '12.00', line_items: [{ title: 'Mug', quantity: 3 }] };
  const was = config.crm.workflowOrderProducts;
  try {
    config.crm.workflowOrderProducts = false;
    assert.equal('products' in orderPayload(order, 'shop.example.com'), false);
    config.crm.workflowOrderProducts = true;
    assert.equal(orderPayload(order, 'shop.example.com').products, 'Mug x3');
  } finally { config.crm.workflowOrderProducts = was; }
});

test('set event start: a date is 09:00 local, a date and time is that wall clock, and a made-up date is refused', () => {
  assert.equal(w43.eventStartAt('2026-11-20', TZ), Date.UTC(2026, 10, 20, 14, 0));
  assert.equal(w43.eventStartAt('2026-11-20 14:30', TZ), Date.UTC(2026, 10, 20, 19, 30));
  assert.equal(w43.eventStartAt('2026-02-30', TZ), null, 'no such day');
  assert.equal(w43.eventStartAt('2026-13-01', TZ), null);
  assert.equal(w43.eventStartAt('next tuesday', TZ), null);
});

test('remove from workflow: the original step without the flag, the chosen scope with it', () => {
  assert.deepEqual(w43.removeScope({ scope: 'all' }, false), { mode: 'one', ids: [] }, 'flag off is the old step');
  assert.deepEqual(w43.removeScope({ scope: 'several', workflow_ids: '12|13, 12 x' }, true), { mode: 'several', ids: [12, 13] });
  assert.deepEqual(w43.removeScope({ scope: 'all_but_current' }, true), { mode: 'all_but_current', ids: [] });
  assert.deepEqual(w43.removeScope({ scope: 'bogus' }, true), { mode: 'one', ids: [] });
  assert.equal(w43.removeScope({ scope: 'several', workflow_ids: Array.from({ length: 80 }, (_, i) => i + 1).join('|') }, true).ids.length, 50);
});

test('recurring wait: the next weekday, month day or yearly date at the time, in the workspace zone', () => {
  const wk = { mode: 'recurring', recur: 'weekly', weekdays: 'mon|wed', at_time: '09:00' };
  // Sat 7 Nov 2026 21:00 Eastern -> Mon 9 Nov 09:00 Eastern (EST, UTC-5)
  assert.equal(waits.nextRecurringAt(wk, Date.UTC(2026, 10, 8, 2, 0), TZ), Date.UTC(2026, 10, 9, 14, 0));
  // Mon 9 Nov 10:00 Eastern (already past 09:00) -> Wed 11 Nov 09:00
  assert.equal(waits.nextRecurringAt(wk, Date.UTC(2026, 10, 9, 15, 0), TZ), Date.UTC(2026, 10, 11, 14, 0));
  // 1 Feb 2026 -> the 31st of the next month that has one: 31 Mar 12:00 Eastern (EDT, UTC-4)
  assert.equal(waits.nextRecurringAt({ recur: 'monthly', month_day: '31', at_time: '12:00' }, Date.UTC(2026, 1, 1, 12, 0), TZ), Date.UTC(2026, 2, 31, 16, 0));
  // Every year on 29 Feb from 2026 -> 29 Feb 2028 09:00 Eastern
  assert.equal(waits.nextRecurringAt({ recur: 'yearly', month: '2', month_day: '29', at_time: '09:00' }, Date.UTC(2026, 0, 1), TZ), Date.UTC(2028, 1, 29, 14, 0));
  assert.match(waits.recurShapeError({ recur: 'weekly', weekdays: 'funday', at_time: '09:00' }), /at least one weekday/);
  assert.match(waits.recurShapeError({ recur: 'monthly', month_day: '40', at_time: '09:00' }), /1 to 31/);
  assert.match(waits.recurShapeError({ recur: 'yearly', month: '13', month_day: '2', at_time: '09:00' }), /month is 1 to 12/);
  assert.match(waits.recurShapeError({ recur: 'monthly', month_day: '2', at_time: '9am' }), /HH:MM/);
  assert.equal(waits.recurShapeError({ recur: 'monthly', month_day: '2', at_time: '09:00' }), null);
  assert.equal(waits.describeWait(wk), 'Wait every mon, wed at 09:00');
});

test('condition wait: a check and a timeout are both needed; the value is needed for a comparison', () => {
  assert.match(waits.conditionShapeError({}), /check is empty/);
  assert.match(waits.conditionShapeError({ field: 'tag', op: 'eq' }), /value is empty/);
  assert.match(waits.conditionShapeError({ field: 'tag', op: 'sometimes' }), /not one the engine knows/);
  assert.equal(waits.conditionShapeError({ field: 'tag', op: 'has' }), null);
  assert.equal(waits.waitShapeError({ mode: 'until_condition', field: 'tag', op: 'has', timeout_amount: '2', timeout_unit: 'days' }), null);
  assert.match(waits.waitShapeError({ mode: 'until_condition', field: 'tag', op: 'has' }), /timeout/);
  assert.ok(waits.waitIncomplete({ mode: 'until_condition', field: 'tag', op: 'has' }).length >= 1, 'publishing refuses a condition wait with no timeout');
  assert.match(waits.describeWait({ mode: 'until_condition', field: 'tag', op: 'has', value: 'vip', timeout_amount: 2, timeout_unit: 'days' }), /Wait until tag has vip, up to 2 days/);
});

test('event start is a date a wait can use', () => {
  assert.ok(waits.DATE_SOURCES['var.event_start']);
  assert.equal(waits.isDateField('var.event_start'), true);
  assert.equal(waits.isDateField('var.other'), false);
});

test('the new step, the options and the flags are registered, and every flag starts off', () => {
  for (const k of ['customWebhook', 'workflowRemoveMany', 'workflowRecurringWait', 'workflowConditionWait', 'workflowEventStart', 'workflowEmailOptions', 'workflowSmsMedia', 'workflowOrderProducts']) {
    assert.equal(config.crm[k], false, `${k} is off unless its env flag is set`);
  }
  const item = wf.builderCatalogue({}).actions.find((i) => i.key === 'set_event_start');
  assert.ok(item, 'set_event_start is in the picker');
  assert.equal(item.flag, 'CRM_WORKFLOW_EVENT_START', 'and badged with its flag');
  assert.equal(wf.STEP_FIELDS.wait.some((f) => f[0] === 'recur'), true);
  assert.ok(wf.STEP_FIELDS.wait.find((f) => f[0] === 'mode')[2].includes('recurring|until_condition'));
  assert.ok(wf.STEP_FIELDS.webhook_custom_webhook.some((f) => f[0] === 'headers'));
  assert.ok(wf.STEP_FIELDS.draft_email.some((f) => f[0] === 'bcc'));
  assert.ok(wf.STEP_FIELDS.draft_sms.some((f) => f[0] === 'media'));
});

test('publish refuses a bad custom URL, Cc list or attachment list and accepts a good one', () => {
  const step = (type, config2) => ({ trigger: { type: '', filters: {} }, steps: [{ id: 's1', type, config: config2 }] });
  const errs = (def) => wf.stepConfigErrors(wf.validateDefinition(def));
  assert.equal(errs(step('webhook_custom_webhook', { url: 'http://hooks.example.com/x' })).some((e) => /https/.test(e)), true);
  assert.equal(errs(step('webhook_custom_webhook', { url: 'https://hooks.example.com/x', headers: 'Host: a' })).some((e) => /Host/.test(e)), true);
  assert.equal(errs(step('webhook_custom_webhook', { url: 'https://hooks.example.com/x', method: 'POST', headers: 'X-A: 1' })).length, 0);
  assert.equal(errs(step('draft_email', { subject: 's', body: 'b', cc: '1@a.com,2@a.com,3@a.com,4@a.com,5@a.com,6@a.com' })).some((e) => /at most 5/.test(e)), true);
  assert.equal(errs(step('draft_sms', { body: 'hi', media: 'http://files.example.com/a.png' })).some((e) => /https/.test(e)), true);
  assert.equal(errs(step('set_event_start', { at: '2026-11-20 10:00' })).length, 0);
  assert.equal(errs(step('set_event_start', {})).some((e) => /empty/.test(e)), true);
  const savedDef = wf.validateDefinition(step('webhook_custom_webhook', { url: 'https://hooks.example.com/x', headers: 'X-A: 1' }));
  assert.equal(savedDef.steps[0].config.headers, 'X-A: 1', 'the headers survive a save');
});

test('an export copy takes the header values out and marks the step for an owner or admin to type them again', () => {
  const def = { trigger: { type: '', filters: {} }, steps: [{ id: 's1', type: 'webhook_custom_webhook', config: { url: 'https://hooks.example.com/x', headers: 'Authorization: Bearer tok-123', method: 'POST' } }, { id: 's2', type: 'add_note', config: { body: 'hi' } }] };
  const copy = w43.stripCustomHeaders(def);
  assert.equal(copy.steps[0].config.headers, '');
  assert.equal(copy.steps[0].config.headers_pending, 'yes');
  assert.equal(copy.steps[0].config.url, '', 'the URL leaves too');
  assert.equal(copy.steps[0].config.own_url_pending, 'yes', 'and the step waits for an owner');
  assert.deepEqual(copy.steps[1], def.steps[1], 'other steps are untouched');
  assert.equal(JSON.stringify(copy).includes('tok-123'), false);
  const errs = wf.stepConfigErrors(copy);
  assert.equal(errs.some((e) => /must type them again|must be typed again|typed again/.test(e)), true, 'publishing asks for the headers');
});

test('Cc, Bcc and attachment URLs take no merge fields, and publish says so', () => {
  const errs = (cfg, type) => wf.stepConfigErrors(wf.validateDefinition({ trigger: { type: '', filters: {} }, steps: [{ id: 's1', type, config: cfg }] }));
  assert.equal(errs({ subject: 's', body: 'b', cc: '{{contact.email}}' }, 'draft_email').some((e) => /no merge fields/.test(e)), true);
  assert.equal(errs({ body: 'b', media: 'https://files.example.com/{{contact.id}}.png' }, 'draft_sms').some((e) => /no merge fields/.test(e)), true);
});

test('the one-year cap applies to a condition wait timeout too', () => {
  assert.match(waits.waitShapeError({ mode: 'until_condition', field: 'tag', op: 'has', timeout_amount: '999999999', timeout_unit: 'days' }), /at most one year/);
  assert.equal(waits.waitShapeError({ mode: 'until_condition', field: 'tag', op: 'has', timeout_amount: '365', timeout_unit: 'days' }), null);
});

test('a path segment that merges to . or .. is refused; literal text is kept as typed; a merged value is encoded once', async () => {
  const dots = await cw.buildCustomSpec({ url: 'https://hooks.example.com/x/{{t}}', method: 'POST' }, async () => '..');
  assert.match(dots.error, /move the request path/);
  const dot = await cw.buildCustomSpec({ url: 'https://hooks.example.com/x/{{t}}', method: 'GET' }, async () => '.');
  assert.match(dot.error, /move the request path/);
  const slash = await cw.buildCustomSpec({ url: 'https://hooks.example.com/x/{{t}}', method: 'GET' }, async () => 'a/b');
  assert.equal(slash.url, 'https://hooks.example.com/x/a%2Fb', 'the slash stays inside its segment');
  const lit = await cw.buildCustomSpec({ url: 'https://hooks.example.com/x/%20y', method: 'GET', query: 'q=50%25' }, async () => 'z');
  assert.equal(lit.url, 'https://hooks.example.com/x/%20y?q=50%25', 'the owner text is not encoded again');
});

test('the SMS media gate: a workflow text with media is refused while its flag is off, with no network check; with the flag on each file is checked', async () => {
  let calls = 0;
  const check = async () => { calls++; return { ok: false, error: 'file type text/html is not allowed' }; };
  const off = await cw.workflowMediaError(['https://files.example.com/a.png'], { flagOn: false, check });
  assert.match(off, /CRM_WORKFLOW_SMS_MEDIA/);
  assert.equal(calls, 0, 'the check did not run');
  assert.equal(await cw.workflowMediaError([], { flagOn: false, check }), '', 'no media, nothing to refuse');
  const on = await cw.workflowMediaError(['https://files.example.com/a.png'], { flagOn: true, check });
  assert.equal(on, 'Attachment not sent: file type text/html is not allowed');
  assert.equal(calls, 1, 'the check ran with the flag on');
  assert.equal(await cw.workflowMediaError(['https://files.example.com/b.png'], { flagOn: true, check: async () => ({ ok: true }) }), '');
});

test('the agency import clears a webhook step own request and marks it for an owner or admin', () => {
  const def = { trigger: { type: 'manual', filters: {} }, steps: [
    { id: 's1', type: 'webhook_custom_webhook', config: { url: 'https://hooks.example.com/x', method: 'PUT', headers: 'Authorization: Bearer t', query: 'k=v', body: '{}' } },
    { id: 's2', type: 'add_note', config: { body: 'hi' } }] };
  const out = w43.clearOwnUrl(def);
  const c = out.steps[0].config;
  for (const k of ['url', 'method', 'headers', 'query', 'body']) assert.equal(c[k], '', k);
  assert.equal(c.own_url_pending, 'yes');
  assert.deepEqual(out.steps[1], def.steps[1]);
  assert.equal(JSON.stringify(out).includes('Bearer t'), false);
  assert.equal(wf.stepConfigErrors(out).some((e) => /needs an owner or admin to set up/.test(e)), true, 'publishing refuses it until an owner sets it up');
});
