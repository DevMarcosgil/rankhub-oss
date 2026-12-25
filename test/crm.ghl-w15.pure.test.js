// test/crm.ghl-w15.pure.test.js — GoHighLevel parity W1.5, the parts that need no database: merge-field filling and fallbacks (D-A1-124),
// the new custom field types and their cleaning (D-A1-071), the file type check (D-A1-005). Every name and address here is a fixture.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newVault, fillTokens, rightNow, WHOLE_TOKEN, MERGE_KEYS } from '../src/crm/merge-tokens.js';
import { coerceNew, buildConfig, checkUrlRules, configOf } from '../src/crm/field-types-w15.js';
import { looksLike } from '../src/crm/field-files-w15.js';
import { sanitizeHtml, checkMergeFields, mergeTokens } from '../src/crm/email-builder.js';

const ctx = (over = {}) => ({ tz: 'America/New_York', custom: { phone_line: '(555) 010-0000', secret: 'SECRET' }, contact: { name: 'Ann Example', first_name: 'Ann', last_name: 'Example', email: '', city: '', source: 'web' }, company: { name: 'Acme' }, user: { name: 'Uma User', first_name: 'Uma', email: 'uma@example.com' }, location: { name: 'Example Roofing', phone: '(555) 010-1111' }, appointment: {}, calendar: {}, ...over });
const fill = (text, c = ctx()) => { const v = newVault(); return v.unseal(fillTokens(text, c, v)); };

test('D-A1-124: a token is filled from its record, and an empty one takes its fallback in double or single quotes', () => {
  assert.equal(fill('Hi {{contact.first_name}}'), 'Hi Ann');
  assert.equal(fill('Hi {{contact.email | default: "there"}}.'), 'Hi there.');
  assert.equal(fill("Hi {{ contact.city | default : 'your area' }}."), 'Hi your area.');
  assert.equal(fill('Hi {{contact.first_name | default: "there"}}'), 'Hi Ann', 'a fallback never replaces a value');
  assert.equal(fill('Hi {{contact.nothing_here}}!'), 'Hi !', 'an unknown key is blank');
  assert.equal(fill('Hi {{contact.nothing_here | default: "friend"}}!'), 'Hi friend!');
  assert.equal(fill('{{contact.email | default: ""}}x'), 'x');
  assert.equal(fill('A {{foo.bar}} stays', ctx()), 'A {{foo.bar}} stays', 'a namespace that is not a merge namespace is left for the other passes');
});

test('D-A1-124: the full list: user, account, current date, company, attribution and appointment tokens', () => {
  const c = ctx({ contact: { name: 'Ann', 'attributionSource.utmSource': 'ads', 'lastAttributionSource.utmSource': 'mail' }, appointment: { title: 'Roof check', only_start_time: '3:30 PM', 'user.name': 'Uma User' }, calendar: { name: 'Estimates' } });
  assert.equal(fill('{{user.name}} / {{user.email}} / {{user.first_name}}', c), 'Uma User / uma@example.com / Uma');
  assert.equal(fill('{{location.name}} {{location.phone}}', c), 'Example Roofing (555) 010-1111');
  assert.equal(fill('{{company.name}}', c), 'Acme');
  assert.equal(fill('{{contact.attributionSource.utmSource}} then {{contact.lastAttributionSource.utmSource}}', c), 'ads then mail');
  assert.equal(fill('{{appointment.title}} at {{appointment.only_start_time}} with {{appointment.user.name}} on {{calendar.name}}', c), 'Roof check at 3:30 PM with Uma User on Estimates');
  assert.match(fill('{{right_now.year}}-{{right_now.month}}-{{right_now.day}}'), /^20\d\d-\d{1,2}-\d{1,2}$/);
  const rn = rightNow(Date.UTC(2027, 0, 5, 20, 7, 9), 'America/New_York');
  assert.deepEqual([rn.year, rn.month, rn.day, rn.hour, rn.minute, rn.ampm, rn.hour_ampm, rn.day_of_week, rn.month_name, rn.middle_endian_date, rn.little_endian_date], ['2027', '1', '5', '15', '07', 'PM', '3', 'Tuesday', 'January', '01-05-2027', '05-01-2027']);
  assert.equal(fill('{{appointment.title | default: "no appointment"}}', ctx()), 'no appointment');
  for (const ns of Object.keys(MERGE_KEYS)) assert.ok(MERGE_KEYS[ns].length > 0, ns);
});

test('D-A1-124: a value that came from a record is never read as a token, by this pass or a later one', () => {
  const evil = ctx({ contact: { name: '{{custom.secret}}', first_name: '{{link.0123456789}}', email: '', city: '{{right_now.year}}' } });
  const v = newVault();
  const sealed = fillTokens('A {{contact.name}} B {{contact.first_name}} C {{contact.city}}', evil, v);
  assert.ok(!sealed.includes('SECRET') && !sealed.includes('{{'), 'sealed text carries markers, not the values');
  // a later pass (the link pass, the job pass) sees only markers
  const later = sealed.replace(/\{\{\s*(link|custom|job)\.[a-z0-9_]+\s*\}\}/g, 'EVALUATED');
  assert.equal(v.unseal(later), 'A {{custom.secret}} B {{link.0123456789}} C {{right_now.year}}');
  // a fallback is plain text too
  assert.equal(fill('{{contact.email | default: "x"}}', evil), 'x');
  // the markers cannot be forged in a template or a value
  const v2 = newVault(); const forged = '0';
  assert.equal(v2.unseal(fillTokens(`${v2.strip(forged)}{{custom.secret}}`, ctx(), v2)), '0SECRET');
  const v3 = newVault(); const m = v3.seal(`a0b`);
  assert.equal(v3.unseal(m), 'a0b', 'marker characters inside a value are dropped');
  // prototype names are not fields
  assert.equal(fill('{{contact.__proto__}}|{{contact.constructor}}|{{custom.constructor}}'), '||');
});

test('D-A1-124: the template check accepts the new tokens and a fallback, and still names a wrong one', () => {
  for (const t of ['contact.first_name', 'contact.first_name | default: "there"', "user.name | default: 'us'", 'right_now.year', 'contact.attributionSource.utmSource', 'appointment.user.name']) assert.ok(WHOLE_TOKEN.test(t), t);
  assert.ok(!WHOLE_TOKEN.test('contact.first_name | default: "a{b"'));
  const known = checkMergeFields(['Hi {{contact.first_name | default: "there"}} {{user.name}} {{location.phone}} {{right_now.year}} {{contact.attributionSource.utmSource}} {{contact.city}} {{appointment.title}}'], {});
  assert.deepEqual(known.unknown, [], JSON.stringify(known));
  const bad = checkMergeFields(['{{contact.nothing}} {{user.password}} {{contact.first_name | default: "x"}}'], {});
  assert.deepEqual(bad.unknown.sort(), ['contact.nothing', 'user.password']);
  assert.deepEqual(mergeTokens('{{ a.b }} {{c.d | default: "x"}}'), ['a.b', 'c.d | default: "x"']);
});

test('D-A1-071: a date and time is kept as YYYY-MM-DDTHH:MM and a wrong one is refused', () => {
  const f = { field_type: 'datetime', label: 'Visit' };
  assert.equal(coerceNew(f, '2027-03-04T09:30'), '2027-03-04T09:30');
  assert.equal(coerceNew(f, '2027-03-04 09:30:15'), '2027-03-04T09:30');
  for (const bad of ['2027-02-30T09:30', '2027-03-04', '2027-03-04T25:00', 'tomorrow']) assert.throws(() => coerceNew(f, bad), /date and time/, bad);
});

test('D-A1-071: rich text is cleaned: no script, no event handler, no javascript: address, no form control', () => {
  const f = { field_type: 'richtext', label: 'Notes' };
  const dirty = '<p onclick="steal()">Hi <b>there</b></p><script>alert(1)</script><img src="x" onerror="alert(2)"><img src="https://example.com/a.png" onerror=alert(3)><a href="javascript:alert(4)">bad</a><a href="https://example.com/ok" onmouseover="x()">ok</a><iframe src="https://example.com"></iframe><svg onload=alert(5)></svg><input name="p" autofocus onfocus=alert(6)><style>body{display:none}</style>';
  const clean = coerceNew(f, dirty);
  assert.ok(!/<script|onerror|onclick|onmouseover|onload|onfocus|javascript:|<iframe|<svg|<input|<style|alert\(/i.test(clean), clean);
  assert.match(clean, /<b>there<\/b>/); assert.match(clean, /<a href="https:\/\/example\.com\/ok">ok<\/a>/); assert.match(clean, /<img src="https:\/\/example\.com\/a\.png">/);
  assert.equal(sanitizeHtml(clean), clean, 'cleaning again changes nothing (so render-time cleaning is safe to repeat)');
  assert.equal(coerceNew(f, '<p> </p><br>'), null, 'empty formatting is empty');
  assert.throws(() => coerceNew(f, 'x'.repeat(40001)), /too long/);
});

test('D-A1-071: a user field takes an id, and a file or signature field is never set by a typed value', () => {
  assert.equal(coerceNew({ field_type: 'user', label: 'Rep' }, '12'), '12');
  assert.throws(() => coerceNew({ field_type: 'user', label: 'Rep' }, 'Morgan'), /Choose a person/);
  for (const t of ['file', 'signature']) assert.throws(() => coerceNew({ field_type: t, label: 'Doc' }, '5|x.pdf'), /uploading/);
  assert.equal(coerceNew({ field_type: 'text', label: 'T' }, 'x'), undefined, 'other types are not this module');
});

test('D-A1-071: website domain rules: an allowed list, a blocked list, subdomains follow their domain', () => {
  const f = (cfg) => ({ field_type: 'url', label: 'Site', config: cfg });
  const allow = buildConfig('url', { url_allow: 'https://www.Example.com/path, example.org' }, null);
  assert.deepEqual(allow.url_allow, ['example.com', 'example.org']);
  checkUrlRules(f(allow), 'https://example.com/a'); checkUrlRules(f(allow), 'https://shop.example.org/x'); checkUrlRules(f(allow), 'https://www.example.com/');
  assert.throws(() => checkUrlRules(f(allow), 'https://evil-example.com/'), /must be an address on/);
  assert.throws(() => checkUrlRules(f(allow), 'https://example.com.evil.net/'), /must be an address on/);
  const block = buildConfig('url', { url_block: 'example.net' }, null);
  checkUrlRules(f(block), 'https://example.com'); assert.throws(() => checkUrlRules(f(block), 'https://a.example.net/x'), /cannot be an address on/);
  assert.throws(() => buildConfig('url', { url_allow: 'not a domain' }, null), /not a domain/);
  assert.throws(() => buildConfig('url', { url_allow: 'a.com', url_block: 'a.com' }, null), /both allowed and blocked/);
  assert.equal(buildConfig('url', { url_allow: '' }, null, { url_allow: ['a.com'] }), null, 'an empty list takes the rule off');
});

test('D-A1-071: a dropdown choice can carry a picture; only web addresses of listed choices are kept', () => {
  const cfg = buildConfig('select', { option_images_text: 'Brick = https://example.com/brick.png\nStone = https://example.com/stone.jpg' }, ['Brick', 'Stone', 'Wood']);
  assert.deepEqual(cfg.option_images, { Brick: 'https://example.com/brick.png', Stone: 'https://example.com/stone.jpg' });
  assert.throws(() => buildConfig('select', { option_images_text: 'Glass = https://example.com/g.png' }, ['Brick']), /not one of the dropdown/);
  assert.throws(() => buildConfig('select', { option_images_text: 'Brick = javascript:alert(1)' }, ['Brick']), /web address/);
  assert.throws(() => buildConfig('select', { option_images_text: 'Brick = data:image/png;base64,AAAA' }, ['Brick']), /web address/);
  assert.deepEqual(buildConfig('select', {}, ['Brick'], { option_images: { Brick: 'https://example.com/b.png', Gone: 'https://example.com/g.png' } }).option_images, { Brick: 'https://example.com/b.png' }, 'a choice that was removed loses its picture');
  assert.deepEqual(configOf({ config: '{"accept":["pdf"]}' }), { accept: ['pdf'] }); assert.deepEqual(configOf({ config: null }), {});
  assert.deepEqual(buildConfig('file', { accept: '.PDF, png' }, null).accept, ['pdf', 'png']);
  assert.throws(() => buildConfig('file', { accept: 'exe' }, null), /Allowed file types/);
});

test('D-A1-005: a file must be what its name says: wrong first bytes, a script renamed .png, a binary .txt are refused', () => {
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(20)]);
  assert.ok(looksLike('png', png)); assert.ok(looksLike('jpg', Buffer.from('ffd8ffe000104a46', 'hex'))); assert.ok(looksLike('pdf', Buffer.from('%PDF-1.7\n'))); assert.ok(looksLike('docx', Buffer.from('504b0304', 'hex')));
  assert.ok(looksLike('gif', Buffer.from('GIF89a')));
  assert.ok(looksLike('webp', Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')])));
  assert.ok(!looksLike('png', Buffer.from('<script>alert(1)</script>')), 'a script named .png');
  assert.ok(!looksLike('pdf', Buffer.from('<html><body>hi</body></html>')));
  assert.ok(!looksLike('txt', Buffer.from([0x68, 0x00, 0x69])), 'a binary named .txt');
  assert.ok(looksLike('csv', Buffer.from('a,b\n1,2\n')));
  for (const ext of ['html', 'svg', 'js', 'exe', 'md', '']) assert.ok(!looksLike(ext, Buffer.from('anything')), ext);
});
