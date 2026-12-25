// test/field.proposal-lists-h.pure.test.js — Roofr lane H (2026-10-30), no database: the proposal list (search, status groups,
// sorting, job value, history, won / lost, sent-this-month), the profit card, the change-order list helpers, the sections
// and cover, and the template merge-tag groups. Row ids (RX-w3-.., RX-w8-..) are in the test names.
import test from 'node:test';
import assert from 'node:assert/strict';
import { GROUPS, groupOf, inGroup, groupLabel, parseSort, parseListQuery, likeOf, amountOf, jobValueOf, eventsOf, lastEvent, cardOf, sortCards, canMark, outcomeInput, monthStart, profitCard, relatedLinks, VIEW_MODES } from '../src/field/proposal-lists.js';
import { parseCoQuery, CO_FILTERS, coLabel, totalsOf } from '../src/field/change-order-list.js';
import { resolveSections, defaultSections, addSection, removeSection, setVisible, moveSection, renameSection, planOf, applyOp, addableTypes, coverOf, coverInput, COVER_LAYOUTS, MAX_SECTIONS } from '../src/field/proposal-sections.js';
import { MERGE_TAGS, TAG_GROUPS, renderTags } from '../src/field/templates.js';

const opt = (key, total, o = {}) => ({ key, label: key, ready: true, total_cents: total, subtotal_cents: total, cost_cents: Math.round(total * 0.6), discount_cents: 0, upgrades: [], ...o });
const view = (o = {}) => ({
  id: 1, number: 'P-0001', status: 'sent', expired: false, outcome: null, created_at: '2026-10-01T12:00:00Z', sent_at: '2026-10-02T12:00:00Z',
  options: [opt('good', 500000), opt('better', 700000)], chosen_option: null, chosen_options: [], chosen_upgrades: {}, customer: { name: 'Dana Ross' }, cosigner: null,
  job: { id: 4, job_code: '26-10-Ross', customer_name: 'Dana Ross', address: '12 Oak St' }, views: { count: 0 }, ...o,
});

test('RX-w3-02 status groups: Open = drafts and out for signature; Won/Lost include hand marks, signatures and declines; Expired is its own group', () => {
  const rows = { draft: view({ status: 'draft' }), sent: view({ status: 'viewed' }), signed: view({ status: 'signed' }), declined: view({ status: 'declined' }), expired: view({ status: 'sent', expired: true }), wonHand: view({ status: 'sent', outcome: 'won' }), lostHand: view({ status: 'expired', outcome: 'lost' }) };
  assert.deepEqual(Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, groupOf(v)])), { draft: 'draft', sent: 'sent', signed: 'won', declined: 'lost', expired: 'expired', wonHand: 'won', lostHand: 'lost' });
  const open = Object.entries(rows).filter(([, v]) => inGroup('open', v)).map(([k]) => k);
  assert.deepEqual(open, ['draft', 'sent'], 'Open leaves out won, lost and expired');
  assert.equal(Object.values(rows).filter(v => inGroup('all', v)).length, 7);
  assert.equal(groupLabel(rows.wonHand), 'Won (marked by hand)'); assert.equal(groupLabel(rows.signed), 'Won'); assert.equal(groupLabel(view({ status: 'partially_signed' })), 'Waiting on co-signer');
  assert.deepEqual(GROUPS.map(g => g.key), ['all', 'open', 'draft', 'sent', 'won', 'lost', 'expired']);
});

test('RX-w3-01 search: the query is trimmed, capped and LIKE-escaped so a percent sign or underscore is a literal', () => {
  assert.equal(parseListQuery({ q: '  oak st  ' }).q, 'oak st');
  assert.equal(parseListQuery({ q: 'x'.repeat(200) }).q.length, 80);
  assert.equal(likeOf('50%_off\\'), '%50\\%\\_off\\\\%');
  assert.equal(parseListQuery({ group: 'nope' }).group, 'all'); assert.equal(parseListQuery({ group: 'won' }).group, 'won');
});

test('RX-w3-05 view mode: cards by default, table only when asked; anything else falls back', () => {
  assert.equal(parseListQuery({}).view, 'cards'); assert.equal(parseListQuery({ view: 'table' }).view, 'table'); assert.equal(parseListQuery({ view: 'grid' }).view, 'cards');
  assert.deepEqual(VIEW_MODES, ['cards', 'table']);
});

test('RX-w3-04 sorting: whitelisted keys with a sign; unknown keys fall back to newest first; missing amounts sort last either way', () => {
  assert.deepEqual(parseSort('-amount'), { key: 'amount', dir: 'desc' }); assert.deepEqual(parseSort('+customer'), { key: 'customer', dir: 'asc' });
  assert.deepEqual(parseSort('customer'), { key: 'customer', dir: 'asc' }); assert.deepEqual(parseSort('drop table'), { key: 'created', dir: 'desc' });
  const cards = [{ id: 1, customer: 'bob', amount_cents: 300, created_at: '2026-01-01' }, { id: 2, customer: 'Amy', amount_cents: null, created_at: '2026-03-01' }, { id: 3, customer: 'cat', amount_cents: 900, created_at: '2026-02-01' }];
  assert.deepEqual(sortCards(cards, 'amount', 'desc').map(c => c.id), [3, 1, 2]);
  assert.deepEqual(sortCards(cards, 'amount', 'asc').map(c => c.id), [1, 3, 2], 'the unpriced one is last ascending too');
  assert.deepEqual(sortCards(cards, 'customer', 'asc').map(c => c.id), [2, 1, 3], 'case-insensitive');
  assert.deepEqual(sortCards(cards, 'created', 'desc').map(c => c.id), [2, 3, 1]);
  assert.deepEqual(sortCards(cards, 'created', 'asc').map(c => c.id), [1, 3, 2]);
});

test('RX-w3-06 proposal amount vs job value: the amount is the signed total once signed, else the priced range; job value adds signed change orders and only exists once signed', () => {
  assert.deepEqual(amountOf(view()), { cents: 500000, max: 700000 });
  assert.deepEqual(amountOf(view({ options: [opt('good', 0, { ready: false, total_cents: null })] })), { cents: null, max: null });
  const signed = view({ status: 'signed', chosen_option: 'better', chosen_options: ['better'] });
  assert.deepEqual(amountOf(signed), { cents: 700000, max: 700000 });
  assert.equal(jobValueOf(signed, 25000), 725000); assert.equal(jobValueOf(signed, -10000), 690000);
  assert.equal(jobValueOf(view(), 25000), null, 'unsigned: no job value');
});

test('RX-w3-15 a co-signer shows as +1 on the customer cell', () => {
  assert.equal(cardOf(view({ cosigner: { name: 'Lee' } })).cosigner_extra, 1); assert.equal(cardOf(view()).cosigner_extra, 0);
  assert.equal(cardOf(view()).customer, 'Dana Ross');
});

test('RX-w3-07 history: created / sent / emailed / opened / signed come from the proposal, in time order, with the creator; hand rows join in; the last one is the list line', () => {
  const v = view({ status: 'signed', signed_at: '2026-10-04T12:00:00Z', views: { count: 3, first_at: '2026-10-03T12:00:00Z' } });
  const ev = eventsOf(v, { creator: 'Marcos', sends: [{ channel: 'email', destination: 'dana@example.com', created_at: '2026-10-02T12:05:00Z' }, { channel: 'sms', destination: '(859) 555-0100', created_at: '2026-10-02T12:06:00Z' }], stored: [{ kind: 'copied', created_at: '2026-10-05T00:00:00Z', note: 'Copied from P-0000' }] });
  assert.deepEqual(ev.map(e => e.kind), ['created', 'sent', 'emailed', 'texted', 'viewed', 'signed', 'copied']);
  assert.equal(ev[0].label, 'Drafted by Marcos'); assert.equal(ev[2].label, 'Emailed to dana@example.com'); assert.match(ev[4].label, /3 opens/);
  assert.equal(lastEvent(ev).kind, 'copied'); assert.equal(lastEvent([]), null);
  assert.equal(eventsOf(view({ created_at: null, sent_at: null }), {}).length, 0, 'no timestamps, no events');
  const declined = eventsOf(view({ status: 'declined', declined_at: '2026-10-06T00:00:00Z', decline_reason: 'Too high' }));
  assert.equal(lastEvent(declined).label, 'Declined: Too high');
  const card = cardOf(v, { creator: 'Marcos', events: ev });
  assert.equal(card.last.kind, 'copied'); assert.equal(card.created_by, 'Marcos'); assert.equal(card.events[0].kind, 'copied', 'newest first for the expandable log');
});

test('RX-w3-03 mark won / lost by hand: only a proposal that went out; a signed one is already won; a draft is refused; clearing is allowed', () => {
  assert.equal(canMark(view({ status: 'sent' })), true); assert.equal(canMark(view({ status: 'expired' })), true); assert.equal(canMark(view({ status: 'declined' })), true);
  assert.equal(canMark(view({ status: 'draft' })), false); assert.equal(canMark(view({ status: 'signed' })), false);
  assert.deepEqual(outcomeInput({ outcome: 'WON', note: ' verbal yes \n' }, view()), { outcome: 'won', note: 'verbal yes' });
  assert.deepEqual(outcomeInput({ outcome: '' }, view()), { outcome: null, note: '' });
  assert.throws(() => outcomeInput({ outcome: 'maybe' }, view()), /won or lost/);
  assert.throws(() => outcomeInput({ outcome: 'lost' }, view({ status: 'draft' })), /Send the proposal/);
  assert.throws(() => outcomeInput({ outcome: 'lost' }, view({ status: 'signed' })), /already won/);
  assert.equal(outcomeInput({ outcome: 'won', note: 'x'.repeat(500) }, view()).note.length, 200);
});

test('RX-w3-12 sent this month: the count starts at the first of the month in business time (ET), not UTC', () => {
  const a = monthStart(new Date('2026-10-15T12:00:00Z')); const b = monthStart(new Date('2026-11-01T02:00:00Z'));
  assert.equal(new Date(a).toISOString().slice(0, 10), '2026-10-01', 'October');
  assert.equal(new Date(b).toISOString().slice(0, 10), '2026-10-01', '02:00 UTC on Nov 1 is still Oct 31 in Kentucky: still October');
});

test('RX-w8-19 estimate totals card: cost of goods, gross profit, and the same after the discount; not shown for an option with no cost', () => {
  const c = profitCard({ ready: true, cost_cents: 60000, subtotal_cents: 100000, discount_cents: 10000 });
  assert.deepEqual(c, { available: true, cogs_cents: 60000, subtotal_cents: 100000, gross_profit_cents: 40000, margin_bp: 4000, discount_cents: 10000, adjusted_subtotal_cents: 90000, adjusted_gross_profit_cents: 30000, adjusted_margin_bp: 3333 });
  assert.equal(profitCard({ ready: true, cost_cents: null, subtotal_cents: 5 }).available, false);
  assert.match(profitCard({ ready: false }).reason, /not priced/);
});

test('RX-w8-03 related block links the job, the source template and the proposal it was copied from', () => {
  const links = relatedLinks(view({ template_id: 7, template_name: 'Shingle', copied_from: 3 }), 2);
  assert.deepEqual(links.map(l => l.label), ['Job 26-10-Ross', 'Template: Shingle', 'Copied from proposal #3']);
  assert.match(links[1].href, /project=2&template=7/); assert.equal(relatedLinks(view(), 2).length, 1);
});

test('RX-w3-16/18 change-order list: filter keys map to stored statuses, labels are approved / rejected, totals add the money', () => {
  assert.deepEqual(parseCoQuery({ status: 'approved', q: ' deck ' }), { q: 'deck', status: 'approved', statuses: ['signed'] });
  assert.deepEqual(parseCoQuery({ status: 'rejected' }).statuses, ['declined']); assert.equal(parseCoQuery({ status: 'zzz' }).statuses, null);
  assert.deepEqual(CO_FILTERS.map(f => f.key), ['all', 'draft', 'sent', 'approved', 'rejected']);
  assert.equal(coLabel('signed'), 'Approved'); assert.equal(coLabel('declined'), 'Rejected'); assert.equal(coLabel('sent'), 'Waiting for customer');
  assert.deepEqual(totalsOf([{ status: 'signed', delta_cents: 1000 }, { status: 'signed', delta_cents: -250 }, { status: 'sent', delta_cents: 400 }]), { count: 3, approved_cents: 750, waiting_cents: 400, waiting: 1, approved: 2 });
});

test('RX-w8-05/06 + RX-w3-28 sections: default list, add / hide / reorder / delete; Cover stays first and Estimate stays; a text section keeps its text', () => {
  const d = defaultSections();
  assert.deepEqual(d.map(s => s.type), ['cover', 'intro', 'estimate', 'photos', 'report', 'terms', 'warranty']);
  let l = addSection(d, { type: 'text', name: 'Scope notes', content: 'We will tear off to the deck.' });
  assert.equal(l.at(-1).id, 't1'); assert.equal(l.at(-1).content, 'We will tear off to the deck.');
  for (let i = 0; i < 9; i++) l = moveSection(l, 't1', 'up'); // more ups than there are rows: it stops under the cover
  assert.deepEqual(l.map(s => s.id).slice(0, 4), ['cover', 't1', 'intro', 'estimate'], 'moved ahead of the intro, never above the cover');
  assert.equal(moveSection(l, 't1', 'up').map(s => s.id)[1], 't1', 'already first after the cover: no change');
  assert.throws(() => moveSection(l, 'cover', 'down'), /cover stays first/);
  const hidden = setVisible(l, 'terms', false); assert.equal(hidden.find(s => s.id === 'terms').visible, false);
  assert.throws(() => setVisible(l, 'estimate', false), /cannot be hidden/); assert.throws(() => removeSection(l, 'cover'), /stays on every proposal/);
  const removed = removeSection(l, 'warranty'); assert.equal(removed.some(s => s.id === 'warranty'), false);
  assert.ok(addableTypes(removed).includes('warranty') && addableTypes(removed).includes('text'), 'a removed built-in block can be added back');
  assert.equal(addSection(removed, { type: 'warranty' }).at(-1).type, 'warranty');
  assert.throws(() => addSection(d, { type: 'terms' }), /already on this proposal/); assert.throws(() => addSection(d, { type: 'estimate' }), /Section type/);
  assert.throws(() => removeSection(l, 'nope'), /not on this proposal/);
  assert.equal(renameSection(l, 't1', 'Scope', 'New text').find(s => s.id === 't1').content, 'New text');
  let many = d; for (let i = 0; i < MAX_SECTIONS - d.length; i++) many = addSection(many, { type: 'text' });
  assert.throws(() => addSection(many, { type: 'text' }), /at most/);
});

test('RX-w8-05 resolveSections repairs whatever is stored: null is the default list, junk is dropped, Cover goes first, Estimate comes back visible, duplicates collapse', () => {
  assert.deepEqual(resolveSections(null), defaultSections()); assert.deepEqual(resolveSections('not json'), defaultSections());
  const r = resolveSections(JSON.stringify([{ id: 'terms', type: 'terms', visible: false }, { id: 'x', type: 'bogus' }, { id: 'terms2', type: 'terms' }, { id: 't1', type: 'text', content: 'Hi', name: 'Hello' }, { id: 'estimate', type: 'estimate', visible: false }]));
  assert.deepEqual(r.map(s => s.type), ['cover', 'terms', 'text', 'estimate']);
  assert.equal(r.find(s => s.type === 'estimate').visible, true); assert.equal(r.find(s => s.type === 'terms').visible, false);
  assert.equal(applyOp(defaultSections(), { op: 'down', section_id: 'intro' }).map(s => s.id)[2], 'intro');
  assert.throws(() => applyOp(defaultSections(), { op: 'explode' }), /Unknown section change/);
});

test('RX-w8-05 planOf: what the page and the PDF read: visible built-ins, and text sections split before / after the Estimate', () => {
  let l = addSection(addSection(defaultSections(), { type: 'text', name: 'Before', content: 'b' }), { type: 'text', name: 'After', content: 'a' });
  for (let i = 0; i < 9; i++) l = moveSection(l, 't1', 'up');
  l = setVisible(l, 'photos', false);
  const plan = planOf(l);
  assert.deepEqual(plan.before.map(s => s.name), ['Before']); assert.deepEqual(plan.after.map(s => s.name), ['After']);
  assert.equal(plan.show('terms'), true); assert.equal(plan.show('photos'), false); assert.equal(planOf(null).show('photos'), true, 'no stored list = everything shown, as before');
  assert.equal(planOf(setVisible(addSection(defaultSections(), { type: 'text', content: 'x' }), 't1', false)).after.length, 0, 'a hidden text section is not rendered');
  assert.equal(planOf(addSection(defaultSections(), { type: 'text', content: '' })).after.length, 0, 'an empty text section prints nothing');
});

test('RX-w8-04 + RX-w3-23 cover: three layouts, a title (control characters removed, 120 characters), unknown layouts refused on save and shown as classic on read', () => {
  assert.deepEqual(COVER_LAYOUTS.map(l => l.key), ['classic', 'minimal', 'photo_top']);
  assert.deepEqual(coverOf('minimal', '  Roof \u0007plan  '), { layout: 'minimal', title: 'Roof plan' }); assert.equal(coverOf('zzz', '').layout, 'classic');
  assert.deepEqual(coverInput({ cover_layout: 'photo_top', cover_title: 'Your new roof' }, {}), { cover_layout: 'photo_top', cover_title: 'Your new roof' });
  assert.deepEqual(coverInput({}, { cover_layout: 'minimal', cover_title: 'Kept' }), { cover_layout: 'minimal', cover_title: 'Kept' }, 'unsent fields keep their value');
  assert.deepEqual(coverInput({ cover_layout: '', cover_title: '' }, { cover_layout: 'minimal', cover_title: 'x' }), { cover_layout: null, cover_title: null }, 'blank clears');
  assert.throws(() => coverInput({ cover_layout: 'geometric' }, {}), /Cover layout must be one of/);
  assert.equal(coverOf('classic', 'y'.repeat(300)).title.length, 120);
});

test('RX-w3-25 dynamic fields: an Insert-field picker in three groups, insurance tags render when the claim has values and stay as typed when it does not', () => {
  assert.deepEqual(TAG_GROUPS.map(g => g.group), ['Customer', 'Job details', 'Insurance']);
  const all = TAG_GROUPS.flatMap(g => g.tags.map(t => t[0]));
  assert.deepEqual(all.filter(t => !MERGE_TAGS.includes(t)), [], 'every picker tag is a real merge tag');
  assert.ok(MERGE_TAGS.includes('claim_number') && MERGE_TAGS.includes('insurance_carrier'));
  assert.equal(renderTags('Claim {{claim_number}} with {{insurance_carrier}}', { claim_number: 'CL-88', insurance_carrier: 'Acme Mutual' }), 'Claim CL-88 with Acme Mutual');
  assert.equal(renderTags('Claim {{claim_number}}', { customer: 'Dana' }), 'Claim {{claim_number}}', 'no claim on the job: left as typed');
});
