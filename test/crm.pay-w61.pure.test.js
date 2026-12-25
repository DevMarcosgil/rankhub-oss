// test/crm.pay-w61.pure.test.js - no database. GHL parity W6.1 (invoices, estimates and payments): the pure rules.
// Integer cents and half-up rounding (tips, decimal quantities), what an invoice's status becomes when its total changes after a payment,
// reminder days, merge fields in estimate text, invoice layout words, tax IDs, file checks, the six payment permissions, the checkout block
// and the pixel event ids. Names and figures are fixtures.
import './helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const inv = await import('../src/crm/pay-invoice-w61.js');
const att = await import('../src/crm/pay-attach-w61.js');
const pay = await import('../src/crm/payments.js');
const brand = await import('../src/crm/doc-brand.js');
const perm = await import('../src/crm/pay-perm-w61.js');
const pixel = await import('../src/crm/pay-pixel-w61.js');
const builder = await import('../src/crm/email-builder.js');
const merge = await import('../src/crm/merge-tokens.js');
const files = await import('../src/field/files.js');

// ---------- GHL-135: tip, and GHL-149: decimal quantities, in integer cents ----------
test('tip percent: 15% of $333.35 is $50.00 (50.0025 rounds to 5000), 12.5% of $0.07 rounds half up', () => {
  assert.equal(inv.tipCents({ percent: '15' }, 33335), 5000n);
  assert.equal(inv.tipCents({ percent: '12.5' }, 7), 1n, '0.875 cents rounds to 1');
  assert.equal(inv.tipCents({ percent: '10' }, 5), 1n, '0.5 cents rounds half up to 1');
  assert.equal(inv.tipCents({ percent: '100' }, 12345), 12345n);
});
test('tip: a typed amount is whole cents, a bad percent or amount is refused', () => {
  assert.equal(inv.tipCents({ amount: '25.00' }, 0), 2500n);
  assert.equal(inv.tipCents({ amount: '$7.5' }, 0), 750n);
  for (const bad of ['0', '101', '-5', 'abc', '12.345']) assert.throws(() => inv.tipCents({ percent: bad }, 1000), /Tip percent/, bad);
  assert.throws(() => inv.tipCents({ amount: '1.234' }, 0), /dollar amount/);
});
test('decimal quantities: up to three decimals, totals round half up per line, never a float', () => {
  assert.equal(pay.milliOf('2.5'), 2500n);
  assert.equal(pay.milliOf('0.001'), 1n);
  assert.equal(pay.milliOf('12.345'), 12345n);
  assert.throws(() => pay.milliOf('1.2345'), /up to 3 decimals/);
  assert.throws(() => pay.milliOf('0'), /more than 0/);
  const t = pay.totals([{ quantity_milli: 2500n, unit_price_cents: 3333n, taxable: 1 }, { quantity_milli: 333n, unit_price_cents: 1001n, taxable: 0 }], 0n, 600);
  // 2.5 x 33.33 = 83.325 -> 8333 (half up); 0.333 x 10.01 = 3.33333 -> 333
  assert.deepEqual(t.lines.map((l) => l.line_total_cents), [8333n, 333n]);
  assert.equal(t.subtotal, 8666n);
  assert.equal(t.tax, 500n, '6% of the taxable $83.33 = 4.9998 -> 500');
  assert.equal(t.total, 9166n);
});

// ---------- D-A6-027: the status after an invoice is edited following a payment ----------
test('an edited invoice never loses what was paid: status follows the new total, below paid is refused', () => {
  assert.equal(inv.statusAfterRevision({ total: 100000, paid: 40000, credited: 0 }), 'partial');
  assert.equal(inv.statusAfterRevision({ total: 150000, paid: 40000, credited: 10000 }), 'partial');
  assert.equal(inv.statusAfterRevision({ total: 40000, paid: 40000, credited: 0 }), 'paid', 'lowered to exactly what was paid');
  assert.equal(inv.statusAfterRevision({ total: 50000, paid: 40000, credited: 10000 }), 'paid', 'payments plus credits cover it');
  assert.equal(inv.statusAfterRevision({ total: 39999, paid: 40000, credited: 0 }), null, 'a total below the amount paid is refused');
  assert.equal(inv.statusAfterRevision({ total: 45000, paid: 40000, credited: 10000 }), null);
  assert.equal(inv.statusAfterRevision({ total: 90000, paid: 0, credited: 0 }), 'issued');
});
test('revision lines: JSON or flat form fields, remove tick, the empty add-a-line row is skipped, quantities and prices are exact', () => {
  const a = inv.parseRevisionLines({ lines: JSON.stringify([{ id: 7, description: 'Tear off', quantity: '2.5', unit_price: '120.10', unit: 'sq', taxable: '1' }, { description: 'New gutter', quantity: '1', unit_price: '300' }]) });
  assert.deepEqual(a.map((l) => [l.id, l.description, l.quantity_milli, l.unit_price_cents, l.unit, l.taxable]), [[7, 'Tear off', 2500n, 12010n, 'sq', 1], [null, 'New gutter', 1000n, 30000n, 'each', 0]]);
  const f = inv.parseRevisionLines({ line_id_0: '7', line_desc_0: 'Tear off', line_qty_0: '1', line_price_0: '10', line_id_1: '8', line_desc_1: 'Gone', line_qty_1: '1', line_price_1: '5', line_remove_1: '1', line_id_2: '', line_desc_2: '', line_qty_2: '1', line_price_2: '' });
  assert.deepEqual(f.map((l) => l.id), [7]);
  assert.throws(() => inv.parseRevisionLines({ lines: '[]' }), /at least one line/);
  assert.throws(() => inv.parseRevisionLines({ lines: '[{"description":"x","quantity":"1.2345","unit_price":"1"}]' }), /3 decimals/);
  assert.throws(() => inv.parseRevisionLines({ lines: 'not json' }), /valid JSON/);
});

// ---------- GHL-143: reminders ----------
test('reminder days: before, on and after the due date, inside a three day grace, never for the sent message', () => {
  const rule = (kind, days = 0) => ({ kind, days });
  assert.equal(inv.reminderDate(rule('before', 3), '2026-11-10'), '2026-11-07');
  assert.equal(inv.reminderDate(rule('on'), '2026-11-10'), '2026-11-10');
  assert.equal(inv.reminderDate(rule('after', 5), '2026-11-10'), '2026-11-15');
  assert.equal(inv.reminderDate(rule('sent'), '2026-11-10'), null);
  assert.equal(inv.reminderDate(rule('on'), null), null, 'no due date, no reminder');
  assert.equal(inv.reminderDate(rule('after', 2), new Date('2026-12-30T00:00:00Z')), '2027-01-01', 'month and year roll over');
  assert.equal(inv.reminderDue(rule('before', 3), { dueDate: '2026-11-10', today: '2026-11-06' }), false, 'a day early');
  assert.equal(inv.reminderDue(rule('before', 3), { dueDate: '2026-11-10', today: '2026-11-07' }), true);
  assert.equal(inv.reminderDue(rule('before', 3), { dueDate: '2026-11-10', today: '2026-11-10' }), true, 'still within the grace');
  assert.equal(inv.reminderDue(rule('before', 3), { dueDate: '2026-11-10', today: '2026-11-11' }), false, 'a missed reminder is skipped for good');
  assert.equal(inv.reminderDue(rule('sent'), { dueDate: '2026-11-10', today: '2026-11-10' }), false);
});
test('reminder rule text: kind, channel, days and length limits', () => {
  const ok = inv.cleanRule({ kind: 'after', days: '3', channel: 'email', subject: 'Past due', body: 'Hello {first_name}' });
  assert.deepEqual([ok.kind, ok.days, ok.channel, ok.enabled], ['after', 3, 'email', 1]);
  assert.equal(inv.cleanRule({ kind: 'on', channel: 'sms', body: 'Due today {link}' }).subject, '', 'a text has no subject');
  assert.throws(() => inv.cleanRule({ kind: 'later', channel: 'email', subject: 's', body: 'b' }), /Choose sent/);
  assert.throws(() => inv.cleanRule({ kind: 'before', days: '0', channel: 'email', subject: 's', body: 'b' }), /1 to 90/);
  assert.throws(() => inv.cleanRule({ kind: 'before', days: '91', channel: 'email', subject: 's', body: 'b' }), /1 to 90/);
  assert.throws(() => inv.cleanRule({ kind: 'on', channel: 'sms', body: 'x'.repeat(321) }), /too long/);
  assert.throws(() => inv.cleanRule({ kind: 'on', channel: 'email', subject: '', body: 'b' }), /Subject is required/);
  for (const k of ['sent', 'before', 'on', 'after']) for (const f of ['subject', 'body', 'sms']) assert.ok(inv.DEFAULT_REMINDER[k][f].length > 10, `${k}.${f}`);
});

// ---------- GHL-149: merge fields in estimate text ----------
test('merge fields: filled once, fallbacks used, a value that looks like a token is printed as is, long text is cut', () => {
  const ctx = { contact: { first_name: 'Ivy', name: 'Ivy {{custom.secret}}' }, custom: { secret: 'LEAK', crew: 'Crew A' }, company: {}, user: {}, location: { name: 'Central Roof' }, tz: 'America/New_York' };
  assert.equal(inv.expandMergeText('Hello {{contact.first_name}}, from {{location.name}}', ctx), 'Hello Ivy, from Central Roof');
  assert.equal(inv.expandMergeText('Dear {{contact.nickname | default: "neighbor"}}', ctx), 'Dear neighbor');
  assert.equal(inv.expandMergeText('Name: {{contact.name}}', ctx), 'Name: Ivy {{custom.secret}}', 'a record value is never read as a token');
  assert.equal(inv.expandMergeText('{{custom.crew}} will arrive', ctx), 'Crew A will arrive');
  assert.equal(inv.expandMergeText('No tokens here', ctx), 'No tokens here');
  assert.equal(inv.expandMergeText('{{contact.first_name}}'.repeat(10), ctx, 12), 'IvyIvyIvyIvy');
  assert.equal(inv.expandMergeText('{{contact.unknown_field}}x', ctx), 'x');
  assert.ok(merge.MERGE_NAMESPACES.includes('contact'));
});

// ---------- D-A6-026, D-A6-028: layout words and tax IDs ----------
test('invoice layout: only changed words are kept, logo place and colour are checked', () => {
  const l = brand.normalizeLayout({ label_invoice: 'Bill', label_billed_to: 'Bill to', label_estimate: 'Estimate', logo_position: 'right', color: '#1F3A5F' });
  assert.deepEqual(l, { labels: { invoice: 'Bill', billed_to: 'Bill to' }, logo_position: 'right', color: '#1f3a5f' });
  assert.deepEqual(brand.normalizeLayout({}), { labels: {}, logo_position: 'left', color: '' });
  assert.throws(() => brand.normalizeLayout({ logo_position: 'center' }), /left, right or none/);
  assert.throws(() => brand.normalizeLayout({ color: 'blue' }), /hex/);
  assert.throws(() => brand.normalizeLayout({ label_invoice: '<b>x</b>' }), /letters, digits/);
  assert.throws(() => brand.normalizeLayout({ label_invoice: 'x'.repeat(25) }), /too long/);
  assert.deepEqual(brand.normalizeLayout({ labels: { due_date: 'Pay by' } }).labels, { due_date: 'Pay by' });
});
test('tax ID: letters, digits, spaces, dots, dashes and slashes; blank clears; nothing else', () => {
  assert.equal(brand.taxIdOf('12-3456789'), '12-3456789');
  assert.equal(brand.taxIdOf('  DE 123 456 789 '), 'DE 123 456 789');
  assert.equal(brand.taxIdOf(''), '');
  assert.throws(() => brand.taxIdOf('<script>'), /letters, digits/);
  assert.throws(() => brand.taxIdOf('1'.repeat(41)), /too long/);
});

// ---------- GHL-142, GHLD-15: uploads ----------
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n');
const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(32)]);
test('attachments: allowed types only, the first bytes must match, size caps, no html or svg', () => {
  assert.equal(att.checkUpload({ name: 'Scope of work.pdf', mimetype: 'application/pdf', buffer: PDF }).ext, 'pdf');
  assert.throws(() => att.checkUpload({ name: 'x.html', mimetype: 'text/html', buffer: Buffer.from('<script>alert(1)</script>') }), /not allowed/);
  assert.throws(() => att.checkUpload({ name: 'x.svg', mimetype: 'image/svg+xml', buffer: Buffer.from('<svg/>') }), /not allowed/);
  assert.throws(() => att.checkUpload({ name: 'evil.pdf', mimetype: 'application/pdf', buffer: Buffer.from('MZ not a pdf') }), /not a real/);
  assert.throws(() => att.checkUpload({ name: 'a.pdf', mimetype: 'application/pdf', buffer: Buffer.alloc(0) }), /empty/);
  assert.throws(() => att.checkUpload({ name: 'a.pdf', mimetype: 'application/pdf', buffer: Buffer.concat([PDF, Buffer.alloc(att.DOC_FILE_MAX_BYTES)]) }), /up to 10 MB/);
  assert.equal(att.checkUpload({ name: 'roof.png', mimetype: 'image/png', buffer: PNG }, { types: att.IMAGE_TYPES, max: att.IMAGE_MAX_BYTES, what: 'picture' }).mime, 'image/png');
  assert.throws(() => att.checkUpload({ name: 'a.pdf', mimetype: 'application/pdf', buffer: PDF }, { types: att.IMAGE_TYPES, max: att.IMAGE_MAX_BYTES }), /not allowed/, 'a product picture must be an image');
  assert.throws(() => att.checkUpload({ name: 'big.png', mimetype: 'image/png', buffer: Buffer.concat([PNG, Buffer.alloc(att.IMAGE_MAX_BYTES)]) }, { types: att.IMAGE_TYPES, max: att.IMAGE_MAX_BYTES, what: 'picture' }), /up to 5 MB/);
});
test('upload input: a multipart file or base64, anything else is refused; the download carries nosniff and a sandbox', () => {
  const up = att.uploadOf({ file: { upload: true, filename: 'a.pdf', mimetype: 'application/pdf', buffer: PDF } });
  assert.equal(up.name, 'a.pdf');
  assert.equal(att.uploadOf({ filename: 'b.pdf', content_base64: PDF.toString('base64') }).buffer.equals(PDF), true);
  assert.throws(() => att.uploadOf({}), /Choose a file/);
  assert.throws(() => att.uploadOf({ filename: 'b.pdf', content_base64: '<<<' }), /not base64/);
  const h = att.downloadHeaders({ mime: 'application/pdf', filename: 'a"b.pdf' });
  assert.match(h['Content-Disposition'], /^attachment;/);
  assert.equal(h['X-Content-Type-Options'], 'nosniff');
  assert.match(h['Content-Security-Policy'], /sandbox/);
  assert.match(att.downloadHeaders({ mime: 'image/png', filename: 'p.png' }, { inline: true })['Content-Disposition'], /^inline;/);
  assert.match(att.downloadHeaders({ mime: 'application/pdf', filename: 'p.pdf' }, { inline: true })['Content-Disposition'], /^attachment;/, 'only a picture may be shown inline');
  assert.ok(files.extOf('a.PDF') === 'pdf');
});

// ---------- D-A6-001: six payment permissions ----------
test('six payment permissions: a role with none is unchanged, one with any gets only those parts, managers get all', () => {
  assert.deepEqual(perm.PAY_PERMISSIONS, ['pay.orders', 'pay.subscriptions', 'pay.transactions', 'pay.taxes', 'pay.products', 'pay.settings']);
  assert.equal(perm.areaDecision(['jobs.view', 'money.view', 'money.edit'], 'settings'), 'legacy');
  assert.equal(perm.areaDecision(['money.view', 'money.edit', 'pay.orders'], 'orders'), true);
  assert.equal(perm.areaDecision(['money.view', 'money.edit', 'pay.orders'], 'transactions'), false);
  assert.equal(perm.areaDecision(new Set(['admin']), 'taxes'), true);
  assert.equal(perm.areaDecision([], 'orders'), 'legacy');
  for (const area of Object.values(perm.ACTION_AREA)) assert.ok(perm.PAY_AREAS.includes(area), area);
  for (const area of Object.values(perm.TAB_AREA)) assert.ok(perm.PAY_AREAS.includes(area), area);
  for (const p of perm.PAY_PERMISSIONS) assert.ok(perm.PAY_LABELS[p], p);
  for (const preset of perm.PAY_PRESETS) for (const k of preset.permissions) assert.ok(/^(jobs|money|documents|pay)\./.test(k), k);
  assert.ok(!perm.PAY_PRESETS.some((p) => p.permissions.includes('admin')), 'no preset is an admin');
});

// ---------- D-A6-016: checkout link block ----------
test('checkout block: only one of our own payment link addresses, rendered with the link, text version carries it', async () => {
  const good = `http://localhost:3000/pay/${'a'.repeat(32)}`;
  assert.equal(builder.isPayLinkUrl(good), true);
  assert.equal(builder.isPayLinkUrl(`http://localhost:3000/pay/${'a'.repeat(32)}/`), true);
  for (const bad of [`https://evil.example/pay/${'a'.repeat(32)}`, 'http://localhost:3000/pay/short', `http://localhost:3000/pay/${'a'.repeat(32)}?x=1`, `http://localhost:3000/d/${'a'.repeat(32)}`, 'javascript:alert(1)', '']) assert.equal(builder.isPayLinkUrl(bad), false, bad);
  const blocks = builder.parseBlocks([{ type: 'checkout', title: 'Roof deposit', price: '$500', description: 'Holds your date', url: good, button_label: 'Pay deposit' }]);
  assert.equal(blocks[0].type, 'checkout');
  assert.equal(blocks[0].button_label, 'Pay deposit');
  assert.throws(() => builder.parseBlocks([{ type: 'checkout', title: 'x', url: 'https://evil.example/pay/' + 'a'.repeat(32) }]), /payment link addresses/);
  assert.throws(() => builder.parseBlocks([{ type: 'checkout', title: '', url: good }]), /product name/);
  assert.match(builder.renderText(blocks), /Pay deposit: http:\/\/localhost:3000\/pay\/a{32}/);
  const html = await builder.renderEmail(blocks, { subject: 's' });
  assert.match(html.html, /Roof deposit/);
  assert.deepEqual(html.links, [good]);
  assert.ok(builder.BLOCK_TYPES.includes('checkout') && builder.BLOCK_LABELS.checkout);
});

// ---------- D-A6-010: pixel events ----------
test('pixel events: a stable id per transaction and event, nothing queued while the flag is off', async () => {
  assert.equal(pixel.eventIdFor('InitiateCheckout', 42), 'ic-tx42');
  assert.equal(pixel.eventIdFor('AddPaymentInfo', 42), 'api-tx42');
  assert.deepEqual(pixel.PIXEL_EVENTS, ['InitiateCheckout', 'AddPaymentInfo']);
  assert.equal(pixel.pixelFlagOn(), false, 'CRM_PAY_PIXEL defaults off');
  const r = await pixel.firePayEvent({ workspaceId: 1, projectId: 1 }, { event: 'InitiateCheckout', contactId: 5, valueCents: 1000, transactionId: 1 });
  assert.equal(r.queued, false);
  assert.match(r.reason, /off/);
  assert.equal((await pixel.firePayEvent({ workspaceId: 1, projectId: 1 }, { event: 'Purchase', contactId: 5, transactionId: 1 })).queued, false, 'only the two checkout events');
});
