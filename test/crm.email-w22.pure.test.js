// test/crm.email-w22.pure.test.js — W2.2 (GHL parity: email providers, unsubscribe, risk check, sequences, folders, import, chat files and
// page rules). No database, no network, no server: plain functions only. All names, addresses and files are fixtures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import * as R from '../src/crm/email-rules-w22.js';
import { sanitizeHtml, parseBlocks, readBlocks, IMPORTED_HTML_MAX } from '../src/crm/email-builder.js';
import { widgetScript } from '../src/crm/chat-widget-script.js';
import { sourceLabel } from '../src/crm/inbox-rules-w21.js';

// ---------------- providers (GHL-783 / 784 / 785) ----------------
test('custom SMTP: only standard mail ports, named hosts, a password on create; the secret is returned for sealing, never echoed in the shape', () => {
  const ok = R.cleanProvider({ kind: 'smtp', label: 'Office', host: 'SMTP.Example.com', port: '2525', username: 'me', password: 'pw', from_email: 'Me@Example.com' });
  assert.deepEqual([ok.value.host, ok.value.port, ok.value.from_email, ok.value.secret], ['smtp.example.com', 2525, 'me@example.com', { password: 'pw' }]);
  for (const port of [22, 80, 443, 993, 3306, 6379, 8080, 0, -1, 'abc']) assert.match(R.cleanProvider({ kind: 'smtp', label: 'x', host: 'smtp.example.com', port, username: 'u', password: 'p' }).error, /port is one of/, `port ${port}`);
  for (const host of ['127.0.0.1', 'localhost', '10.0.0.5', '[::1]', 'smtp', 'a b.example.com', 'smtp.example.com/x', 'user@smtp.example.com', '169.254.169.254']) assert.ok(R.cleanProvider({ kind: 'smtp', label: 'x', host, port: 587, username: 'u', password: 'p' }).error, `host ${host}`);
  assert.match(R.cleanProvider({ kind: 'smtp', label: 'x', host: 'smtp.example.com', username: 'u' }).error, /password/i);
  assert.equal(R.cleanProvider({ kind: 'smtp', label: 'x', host: 'smtp.example.com', username: 'u' }, { editing: true }).value.secret, null, 'a blank password on edit keeps the saved one');
  assert.match(R.cleanProvider({ kind: 'smtp', label: '', host: 'smtp.example.com', username: 'u', password: 'p' }).error, /name/i);
  assert.match(R.cleanProvider({ kind: 'imap', label: 'x' }).error, /smtp or mailgun/);
});
test('Mailgun is refused unless the server flag is on; the region picks one of two fixed API hosts; the key must look like a key', () => {
  const input = { kind: 'mailgun', label: 'MG', domain: 'mg.example.com', region: 'eu', api_key: 'abcd1234efgh5678' };
  assert.match(R.cleanProvider(input).error, /switched off/);
  const ok = R.cleanProvider(input, { mailgunOn: true });
  assert.deepEqual([ok.value.domain, ok.value.region, ok.value.secret], ['mg.example.com', 'eu', { api_key: 'abcd1234efgh5678' }]);
  assert.deepEqual(R.MAILGUN_HOSTS, { us: 'api.mailgun.net', eu: 'api.eu.mailgun.net' });
  assert.match(R.cleanProvider({ ...input, region: 'evil.example.com' }, { mailgunOn: true }).error, /region/);
  assert.match(R.cleanProvider({ ...input, domain: '169.254.169.254' }, { mailgunOn: true }).error, /domain/);
  assert.match(R.cleanProvider({ ...input, api_key: 'short' }, { mailgunOn: true }).error, /API key/);
});
test('the send chain: enabled providers by priority, Mailgun only when the flag is on, the server mailbox last; failover skips refused addresses', () => {
  const rows = [{ id: 3, kind: 'smtp', enabled: 1, priority: 2 }, { id: 1, kind: 'mailgun', enabled: 1, priority: 1 }, { id: 2, kind: 'smtp', enabled: 0, priority: 0 }, { id: 4, kind: 'smtp', enabled: 1, priority: 2 }];
  assert.deepEqual(R.sendChain(rows, { serverSmtp: true, mailgunOn: true }).map((s) => s.provider?.id ?? 'server'), [1, 3, 4, 'server']);
  assert.deepEqual(R.sendChain(rows, { serverSmtp: false, mailgunOn: false }).map((s) => s.provider.id), [3, 4]);
  assert.deepEqual(R.sendChain([], { serverSmtp: false }), []);
  assert.equal(R.shouldFailover('SMTP 535 after password authentication', { bounce: false }), true);
  assert.equal(R.shouldFailover('SMTP 550 after recipient', { bounce: true }), false, 'a refused address will be refused by the next provider too');
  assert.equal(R.shouldFailover('', { bounce: false }), false);
});
test('secrets never leak into a failure reason', () => {
  assert.equal(R.safeReason('login failed for hunter2pass at host', ['hunter2pass']), 'login failed for *** at host');
  assert.ok(!R.safeReason('Mailgun 401: bad key-0123456789abcdef', []).includes('0123456789'));
  assert.equal(R.safeReason('x'.repeat(500)).length, 200);
});
test('reordering must list every provider exactly once', () => {
  assert.deepEqual(R.reorderPlan('3, 1,2', [1, 2, 3]).value, [3, 1, 2]);
  for (const bad of ['1,2', '1,2,3,4', '1,1,2,3', '', 'a,b']) assert.ok(R.reorderPlan(bad, [1, 2, 3]).error, bad);
});

// ---------------- unsubscribe and resubscribe (GHL-794, D-A2-042) ----------------
test('unsubscribe settings: three styles, plain-text words, a landing page that is https only', () => {
  assert.deepEqual(R.cleanUnsub({ unsub_mode: 'preference', unsub_text: 'We are sorry <b>to see you go</b>', unsub_redirect: 'https://example.com/bye#x' }).value, { unsub_mode: 'preference', unsub_text: 'We are sorry b to see you go /b', unsub_redirect: 'https://example.com/bye' });
  assert.equal(R.cleanUnsub({}, { unsub_mode: 'one_step' }).value.unsub_mode, 'one_step', 'an edit that sends nothing keeps what is stored');
  assert.match(R.cleanUnsub({ unsub_mode: 'zero_step' }).error, /one_step, two_step or preference/);
  for (const bad of ['http://example.com/', 'javascript:alert(1)', '//evil.example.com', 'ftp://example.com/', 'https://' + 'a'.repeat(600) + '.com']) assert.ok(R.cleanUnsub({ unsub_redirect: bad }).error, bad);
  assert.equal(R.cleanReason('I never signed up'), 'I never signed up');
  assert.equal(R.cleanReason('<script>'), '');
});
test('only an address the contact unsubscribed from themselves can be resubscribed by their own link', () => {
  assert.equal(R.canResubscribe({ suppressed: 1, source: 'Unsubscribe link' }), true);
  for (const source of ['Spam complaint', 'Bounced (hard)', 'Added to the suppression list', 'Import']) assert.equal(R.canResubscribe({ suppressed: 1, source }), false, source);
  assert.equal(R.canResubscribe({ suppressed: 0, source: 'Unsubscribe link' }), false);
  assert.equal(R.canResubscribe(null), false);
});

// ---------------- risk check (D-A2-109) ----------------
test('risk check: a plain, authenticated email scores low; a shouty, shortened-link email from a free mailbox scores high with a fix for each issue', () => {
  const good = R.riskAssess({ subject: 'Your roof inspection on Tuesday', text: 'Hi Sam, this is a reminder that we will be at your house on Tuesday morning to look at the flashing. Reply here if the time no longer works for you.', html: '', from: 'office@roofs.example.com', dns: { spf: 'pass', dkim: 'pass', dmarc: 'pass' } });
  assert.equal(good.level, 'low'); assert.deepEqual(good.issues, []);
  const bad = R.riskAssess({ subject: 'ACT NOW!!! FREE ROOF', text: 'CLICK HERE for a 100% free roof! Limited time, guarantee, no obligation: https://bit.ly/abc', html: '<a href="https://bit.ly/abc">go</a><img src="https://example.com/a.png">', from: 'me@gmail.com', dns: { spf: 'missing', dkim: 'missing', dmarc: 'missing' } });
  assert.equal(bad.level, 'high');
  const ids = bad.issues.map((i) => i.id);
  for (const id of ['subject_caps', 'subject_bang', 'spam_words', 'short_links', 'free_from', 'spf', 'dkim', 'dmarc', 'no_alt']) assert.ok(ids.includes(id), id);
  assert.ok(bad.issues.every((i) => i.fix && i.message && ['high', 'medium', 'low'].includes(i.severity)));
  assert.equal(bad.issues[0].severity, 'high', 'worst first');
  assert.ok(bad.score <= 100 && bad.score >= 55);
  assert.equal(R.riskAssess({ subject: '', text: '', html: '', from: '', dns: null }).issues.find((i) => i.id === 'subject_missing').severity, 'high');
  assert.equal(R.riskAssess({ subject: 'Hello', text: 'x'.repeat(100), from: 'a@b.example.com', dns: null }).issues.find((i) => i.id === 'dns_unchecked').severity, 'low');
});

// ---------------- campaign export (D-A2-113) ----------------
test('campaign CSV: one row per recipient, every cell formula-safe, bounce kinds split from complaints', () => {
  const csv = R.campaignCsv([
    { name: '=HYPERLINK("http://evil.example")', email: 'a@example.com', status: 'sent', sent_at: '2026-11-01T10:00:00Z', open_count: 2, click_count: 0, bounce_type: '', replied: 1, unsubscribed: 0 },
    { name: 'Bo, "B" Bee', email: 'b@example.com', status: 'sent', sent_at: null, open_count: 0, click_count: 1, bounce_type: 'complaint', replied: 0, unsubscribed: 1 },
    { name: 'Cy', email: 'c@example.com', status: 'sent', sent_at: '2026-11-01T10:00:00Z', open_count: 0, click_count: 0, bounce_type: 'soft', replied: 0, unsubscribed: 0 },
  ]).split('\r\n');
  assert.equal(csv[0], R.EXPORT_COLUMNS.join(','));
  assert.ok(csv[1].startsWith("\"'=HYPERLINK") || csv[1].startsWith("'=HYPERLINK"), csv[1]);
  assert.match(csv[1], /,yes,2,no,0,yes,,no,no$/);
  assert.match(csv[2], /^"Bo, ""B"" Bee"/);
  assert.match(csv[2], /,no,0,yes,1,no,,yes,yes$/);
  assert.match(csv[3], /,soft,no,no$/);
  assert.equal(csv.length, 5); assert.equal(csv[4], '');
});

// ---------------- HTML import (D-A2-116) ----------------
test('HTML import: the body only, scripts and styles dropped, unsafe links and handlers removed, kept as ONE html block that survives the builder', () => {
  const html = '<html><head><title>Fall Special</title><style>.x{color:red}</style><script>alert(1)</script></head><body onload="x()"><h1 style="color:#123456;background:url(javascript:alert(1))">Hi</h1><p>Text <a href="javascript:alert(1)">bad</a> <a href="https://example.com/a" onclick="x()">good</a></p><img src="https://example.com/i.png" onerror="x()"><form action="/x"><input name="a"></form><iframe src="https://evil.example"></iframe></body></html>';
  assert.equal(R.titleOf(html), 'Fall Special');
  const clean = sanitizeHtml(R.bodyOf(html), { maxLength: IMPORTED_HTML_MAX });
  for (const bad of ['<script', 'alert(1)', 'onload', 'onclick', 'onerror', 'javascript:', '<style', '<iframe', '<form', '<input']) assert.ok(!clean.includes(bad), bad);
  assert.ok(clean.includes('href="https://example.com/a"') && clean.includes('<h1') && clean.includes('src="https://example.com/i.png"'));
  const blocks = readBlocks(JSON.stringify([{ type: 'html', html: clean, imported: true }]));
  assert.equal(blocks.length, 1); assert.equal(blocks[0].imported, true);
  // A big import is allowed only for the import path; a hand-written html block keeps the 20,000 character cap.
  const big = '<p>' + 'a'.repeat(30000) + '</p>';
  assert.equal(readBlocks(JSON.stringify([{ type: 'html', html: big, imported: true }])).length, 1);
  assert.equal(readBlocks(JSON.stringify([{ type: 'html', html: big }])).length, 0);
  assert.throws(() => parseBlocks([{ type: 'html', html: big }]), /too long/);
});
test('import addresses: https only, no credentials, no port tricks, no IP addresses or local names', () => {
  assert.equal(R.cleanImportUrl('https://mailchi.mp/abc/fall#top').value, 'https://mailchi.mp/abc/fall');
  for (const bad of ['http://example.com/', 'https://user:pw@example.com/', 'https://example.com:8443/', 'https://127.0.0.1/', 'https://localhost/', 'https://169.254.169.254/latest', 'https://[::1]/', 'file:///etc/passwd', 'not a url', 'https://intranet/', 'https://printer.local/', 'https://metadata.google.internal/']) assert.ok(R.cleanImportUrl(bad).error, bad);
});

// ---------------- folders (D-A2-117) ----------------
test('folders: path with breadcrumbs, depth limit, no cycles, tree order', () => {
  const rows = [{ id: 1, parent_id: null, name: 'Fall' }, { id: 2, parent_id: 1, name: 'Roofing' }, { id: 3, parent_id: 2, name: 'Leads' }, { id: 4, parent_id: 3, name: 'Hot' }, { id: 5, parent_id: null, name: 'Archive' }];
  assert.deepEqual(R.folderPath(rows, 3).map((p) => p.name), ['Fall', 'Roofing', 'Leads']);
  assert.equal(R.folderPath(rows, 99), null);
  assert.equal(R.canMoveFolder(rows, 1, 3), false, 'a folder cannot move inside its own child');
  assert.equal(R.canMoveFolder(rows, 1, 1), false);
  assert.equal(R.canMoveFolder(rows, 5, 4), false, 'it would be five levels deep');
  assert.equal(R.canMoveFolder(rows, 5, 2), true);
  assert.equal(R.canMoveFolder(rows, 4, null), true);
  assert.deepEqual(R.folderTree(rows).map((f) => `${f.depth}:${f.name}`), ['0:Archive', '0:Fall', '1:Roofing', '2:Leads', '3:Hot']);
  assert.ok(R.cleanFolderName('  ').error); assert.equal(R.cleanFolderName(' <b>Q4</b> ').value, 'b Q4 /b');
  const loop = [{ id: 1, parent_id: 2, name: 'a' }, { id: 2, parent_id: 1, name: 'b' }];
  assert.equal(R.folderPath(loop, 1), null, 'a broken loop is reported, never followed forever');
});

// ---------------- sequences (D-A2-047) ----------------
test('sequence steps: plain text, a wait of 0 to 90 days, at least one step, at most twelve', () => {
  const ok = R.cleanSteps([{ subject: ' Hello ', body: 'Hi {{contact.first_name}}\r\nThanks' }, { subject: 'Follow up', body: 'Just checking', delay_days: '3' }]);
  assert.deepEqual(ok.value, [{ delay_days: 0, subject: 'Hello', body: 'Hi {{contact.first_name}}\nThanks' }, { delay_days: 3, subject: 'Follow up', body: 'Just checking' }]);
  assert.ok(R.cleanSteps([]).error); assert.ok(R.cleanSteps('nope').error);
  assert.match(R.cleanSteps([{ subject: '', body: 'x' }]).error, /Step 1 needs a subject/);
  assert.match(R.cleanSteps([{ subject: 's', body: '' }]).error, /needs some text/);
  assert.match(R.cleanSteps([{ subject: 's', body: 'b', delay_days: 91 }]).error, /0 to 90/);
  assert.match(R.cleanSteps([{ subject: 's', body: 'b', delay_days: -1 }]).error, /0 to 90/);
  assert.match(R.cleanSteps([{ subject: 's', body: 'b', delay_days: 1.5 }]).error, /0 to 90/);
  assert.match(R.cleanSteps(Array.from({ length: 13 }, () => ({ subject: 's', body: 'b' }))).error, /up to 12/);
  assert.equal(R.cleanSteps(JSON.stringify([{ subject: 's', body: 'b' }])).value.length, 1, 'the API may send the steps as JSON text');
  const t = new Date('2026-11-01T00:00:00Z');
  assert.equal(R.nextStepAt([{ delay_days: 0 }, { delay_days: 2 }], 1, t).toISOString(), '2026-11-03T00:00:00.000Z');
  assert.equal(R.nextStepAt([{ delay_days: 0 }], 1, t), null);
  assert.deepEqual(R.parseSteps('not json'), []);
  assert.equal(sourceLabel({ source_type: 'sequence', source_name: 'Fall follow-up' }), 'Sent by sequence "Fall follow-up"');
});

// ---------------- chat widget files and voice notes (D-A2-078) ----------------
test('chat files: listed types only, the first bytes must match, 5 MB, voice can be switched off, names are cleaned', () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20)]);
  const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(20)]);
  assert.deepEqual(R.chatFileError('image/png', png).value, { mime: 'image/png', kind: 'image', ext: 'png' });
  assert.deepEqual(R.chatFileError('audio/webm;codecs=opus', webm).value, { mime: 'audio/webm', kind: 'voice', ext: 'webm' });
  assert.match(R.chatFileError('audio/webm', webm, { voiceOn: false }).error, /switched off/);
  assert.match(R.chatFileError('audio/webm', png).error, /does not match/, 'a picture sent as a voice note is refused');
  for (const type of ['text/html', 'application/javascript', 'image/svg+xml', 'application/x-msdownload', 'application/octet-stream', 'text/plain', '']) assert.match(R.chatFileError(type, png).error, /cannot be sent/, type);
  assert.match(R.chatFileError('image/png', Buffer.from('<script>alert(1)</script>')).error, /does not match/);
  assert.match(R.chatFileError('image/png', Buffer.alloc(0)).error, /empty|match/);
  assert.match(R.chatFileError('image/png', Buffer.concat([png, Buffer.alloc(R.CHAT_FILE_MAX_BYTES)])).error, /5 MB/);
  assert.match(R.chatFileError('application/pdf', Buffer.from('%PDF-1.7 fixture')).value.mime, /pdf/);
  assert.ok(!/[\\/<>]/.test(R.chatFileName('../../etc/<b>passwd</b>.html', 'png', 'image')));
  assert.ok(R.chatFileName('../../etc/<b>passwd</b>.html', 'png', 'image').endsWith('.png'));
  assert.equal(R.chatFileName('', 'webm', 'voice'), 'Voice note.webm');
});

// ---------------- page-specific chat widgets (D-A2-081) ----------------
test('page rules: / paths, * wildcards, full addresses; a query string never matters', () => {
  assert.deepEqual(R.cleanPageRules('/pricing\n/services/*\nhttps://example.com/roofs\nexample.com/blog/*').value, ['/pricing', '/services/*', 'https://example.com/roofs', 'example.com/blog/*']);
  for (const bad of ['/a b', '<script>', '/x"y', 'javascript:alert(1)', '//evil.example.com\\x']) assert.ok(R.cleanPageRules(bad).error, bad);
  assert.ok(R.cleanPageRules(Array.from({ length: 21 }, (_, i) => `/p${i}`)).error);
  assert.ok(R.pageMatches('/pricing', 'https://example.com/pricing?x=1#top'));
  assert.ok(R.pageMatches('/pricing', 'https://example.com/pricing/'));
  assert.ok(!R.pageMatches('/pricing', 'https://example.com/pricing/roof'));
  assert.ok(R.pageMatches('/services/*', 'https://example.com/services/roof/repair'));
  assert.ok(R.pageMatches('https://example.com/roofs', 'https://example.com/roofs'));
  assert.ok(!R.pageMatches('https://example.com/roofs', 'https://other.example.com/roofs'));
  assert.ok(R.pageMatches('example.com/blog/*', 'https://example.com/blog/a'));
  assert.ok(!R.pageMatches('/a.b', 'https://example.com/aXb'), 'a dot is a dot, not a wildcard');
});
test('which widget shows: the matching page rule wins, a widget with rules stays hidden elsewhere, the site-wide one shows by default', () => {
  const widgets = [{ token: 'wide', pages: [] }, { token: 'pricing', pages: ['/pricing*'] }, { token: 'blog', pages: ['/blog/*'] }];
  const at = (self, href) => R.routeFor(widgets.find((w) => w.token === self), widgets, href);
  assert.deepEqual(at('pricing', 'https://x.com/pricing/roof'), { show: true, load: null });
  assert.deepEqual(at('wide', 'https://x.com/pricing/roof'), { show: false, load: 'pricing' }, 'the site-wide widget steps aside and the specific one is loaded');
  assert.deepEqual(at('wide', 'https://x.com/about'), { show: true, load: null });
  assert.deepEqual(at('blog', 'https://x.com/about'), { show: false, load: null });
  assert.deepEqual(at('blog', 'https://x.com/blog/a'), { show: true, load: null });
  assert.deepEqual(R.routeFor({ token: 'only', pages: [] }, [{ token: 'only', pages: [] }], 'https://x.com/'), { show: true, load: null }, 'a single widget with no rules behaves as before');
});
test('the widget script parses, carries the routing and file controls, and escapes "<" in its settings', () => {
  const token = 'a'.repeat(32);
  const js = widgetScript({ token, greeting: 'Hi </script><script>alert(1)', color: '#123456', files: true, voice: true, pages: ['/x'], routes: [{ token, pages: ['/x'] }, { token: 'b'.repeat(32), pages: [] }], fields: [] });
  assert.doesNotThrow(() => new vm.Script(js)); // compiled only, never run
  assert.ok(js.includes('routeFor') && js.includes('/file?name=') && js.includes('X-RH-Visitor') && js.includes('MediaRecorder'));
  assert.ok(!js.includes('</script><script>alert(1)'), 'a "<" in a setting can never close the page script tag');
  const off = widgetScript({ token, greeting: 'Hi', color: '#123456', fields: [] });
  assert.doesNotThrow(() => new vm.Script(off));
  assert.ok(off.includes('"files":false') && off.includes('"routes":[]'));
});

// ---------------- template sharing (D-A2-118) ----------------
test('share links are 32 hex characters; anything else is refused before a query', () => {
  assert.ok(R.SHARE_TOKEN_RE.test('a'.repeat(32)));
  for (const bad of ['', 'A'.repeat(32), 'a'.repeat(31), 'a'.repeat(33), '../etc', 'a'.repeat(32) + ' ']) assert.ok(!R.SHARE_TOKEN_RE.test(bad), bad);
});
