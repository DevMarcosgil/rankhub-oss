// test/field.job-proposal-kebab.render.test.js — Roofr L4 RX-w1-36, no database: the proposal card menu on the job page.
// Pure item rules (src/field/proposal-menu.js) and the partial's markup (views/partials/field-job-proposals.ejs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import ejs from 'ejs';
import { identity } from '../src/i18n.js';
import { menuItems, outcomeStatuses } from '../src/field/proposal-menu.js';

const STATUSES = [
  { label: 'Needs Bid', journey_step: 'new_lead' }, { label: 'Sold', journey_step: 'won' }, { label: 'In Progress', journey_step: 'in_progress' },
  { label: 'Canceled', journey_step: 'lost' },
];
const card = (over = {}) => ({ id: 7, title: 'P-0007', status: 'sent', label: 'Sent', amount_cents: 150000, amount_max_cents: null, has_pdf: true, ...over });
const job = (over = {}) => ({ id: 3, status: 'Bid Submitted', trashed: false, ...over });
const ALL = { jobs_edit: true, money_edit: true };
const keys = (c, o = {}) => menuItems(c, { pid: 5, job: job(), perms: ALL, statuses: STATUSES, ...o }).map(i => i.key);

test('outcomeStatuses: the won and lost targets come from the journey step, hidden statuses are skipped, none means null', () => {
  assert.deepEqual(outcomeStatuses(STATUSES), { won: 'Sold', lost: 'Canceled' });
  assert.deepEqual(outcomeStatuses([{ label: 'Custom', journey_step: 'won', hidden: 1 }, { label: 'Open', journey_step: 'new_lead' }]), { won: null, lost: null });
  assert.deepEqual(outcomeStatuses(undefined), { won: null, lost: null });
});

test('a sent proposal with full permissions gets every item the app can do, in menu order, and no Delete', () => {
  assert.deepEqual(keys(card()), ['move-won', 'move-lost', 'preview-send', 'material-order', 'download', 'copy', 'trash']);
  assert.ok(!keys(card()).includes('delete'));
});

test('the trash item (915): a sent proposal voids on the way in, so its item carries the void confirm; a draft trashes plainly; a trashed job or no money.edit hides it', () => {
  const sent = menuItems(card(), { pid: 5, job: job(), perms: ALL, statuses: STATUSES }).find(i => i.key === 'trash');
  assert.equal(sent.confirm, true);
  assert.deepEqual(sent.post.fields, { project: 5, action: 'trash-proposal', id: card().id, revision: card().revision, confirm_void: '1' });
  const draft = menuItems(card({ status: 'draft' }), { pid: 5, job: job(), perms: ALL }).find(i => i.key === 'trash');
  assert.equal(draft.confirm, undefined);
  assert.deepEqual(draft.post.fields, { project: 5, action: 'trash-proposal', id: card({ status: 'draft' }).id, revision: card({ status: 'draft' }).revision });
  assert.ok(!keys(card(), { job: job({ trashed: true }) }).includes('trash'));
  assert.ok(!keys(card(), { perms: { jobs_edit: true, money_edit: false } }).includes('trash'));
});

test('Move to won and Move to lost post the job move: same action, expected status, and the workflow status label', () => {
  const items = menuItems(card(), { pid: 5, job: job(), perms: ALL, statuses: STATUSES });
  const won = items.find(i => i.key === 'move-won').post; const lost = items.find(i => i.key === 'move-lost').post;
  assert.equal(won.url, '/field/job'); assert.deepEqual(won.fields, { project: 5, action: 'move', job_id: 3, expected_status: 'Bid Submitted', status: 'Sold', tab: 'overview' });
  assert.equal(lost.fields.status, 'Canceled');
});

test('the move items hide when the job is already there, the job is in the trash, the person cannot edit jobs, or the workflow has no such status', () => {
  assert.ok(!keys(card(), { job: job({ status: 'Sold' }) }).includes('move-won')); assert.ok(keys(card(), { job: job({ status: 'Sold' }) }).includes('move-lost'));
  assert.ok(!keys(card(), { job: job({ status: 'Canceled' }) }).includes('move-lost'));
  const trashed = keys(card(), { job: job({ trashed: true }) }); assert.ok(!trashed.includes('move-won') && !trashed.includes('move-lost'));
  const viewer = keys(card(), { perms: { jobs_edit: false, money_edit: true } }); assert.ok(!viewer.includes('move-won') && !viewer.includes('move-lost'));
  const none = keys(card(), { statuses: [{ label: 'Open', journey_step: 'new_lead' }] }); assert.ok(!none.includes('move-won') && !none.includes('move-lost'));
});

test('without money.edit: Preview only (no send, no order, no copy); the PDF stays', () => {
  const k = keys(card(), { perms: { jobs_edit: true, money_edit: false } });
  assert.deepEqual(k, ['move-won', 'move-lost', 'preview', 'download']);
});

test('a draft has no PDF to download; a signed proposal offers Preview, the signed PDF and the order, not Preview and send', () => {
  assert.ok(!keys(card({ status: 'draft', has_pdf: false })).includes('download'));
  const signed = menuItems(card({ status: 'signed' }), { pid: 5, job: job(), perms: ALL, statuses: STATUSES });
  assert.ok(signed.some(i => i.key === 'preview') && !signed.some(i => i.key === 'preview-send'));
  assert.equal(signed.find(i => i.key === 'download').href, '/field/proposal/7/signed.pdf?project=5');
  assert.equal(menuItems(card(), { pid: 5, job: job(), perms: ALL, statuses: STATUSES }).find(i => i.key === 'download').href, '/field/proposal/7/proposal.pdf?project=5');
});

test('Make a copy posts the list page copy-proposal action; Material order and Preview and send are plain links', () => {
  const items = menuItems(card(), { pid: 5, job: job(), perms: ALL, statuses: STATUSES });
  assert.deepEqual(items.find(i => i.key === 'copy').post, { action: 'copy-proposal', url: '/field/proposals', fields: { project: 5, action: 'copy-proposal', id: 7 } });
  assert.equal(items.find(i => i.key === 'material-order').href, '/field/order?project=5&proposal=7');
  assert.equal(items.find(i => i.key === 'preview-send').href, '/field/proposal?project=5&id=7');
});

const view = locals => ejs.renderFile(path.resolve('views/partials/field-job-proposals.ejs'), { tr: identity, ...locals }, { views: [path.resolve('views')] });
const money = c => '$' + (Number(c) / 100).toFixed(2);
const withItems = (c, o = {}) => ({ ...c, items: menuItems(c, { pid: 5, job: job(), perms: ALL, statuses: STATUSES, ...o }) });

test('the partial draws a <details> kebab per card with each item as a link or a form, and no script', async () => {
  const html = await view({ pc: { job: job(), cards: [withItems(card()), withItems(card({ id: 8, title: 'Draft #8', status: 'draft', label: 'Draft', has_pdf: false }))] }, pid: 5, money });
  assert.equal((html.match(/<details class="proposal-kebab"/g) || []).length, 2);
  assert.ok(html.includes('P-0007') && html.includes('$1500.00') && html.includes('⋮'));
  assert.ok(html.includes('<input type="hidden" name="status" value="Sold">') && html.includes('<input type="hidden" name="action" value="move">'));
  assert.ok(html.includes('action="/field/proposals"') && html.includes('value="copy-proposal"'));
  assert.ok(html.includes('href="/field/order?project=5&amp;proposal=7"'));
  assert.ok(!html.includes('<script'));
  const draft = html.slice(html.indexOf('data-proposal="8"'));
  assert.ok(!draft.includes('Download proposal'), 'a draft without a PDF has no download item');
});

test('the partial escapes user text and omits the kebab when no item applies; an empty job offers to start one', async () => {
  const evil = withItems(card({ title: '<img src=x onerror=alert(1)>' }), { perms: {}, statuses: [] });
  const html = await view({ pc: { job: job(), cards: [{ ...evil, items: [] }] }, pid: 5, money });
  assert.ok(!html.includes('<img src=x') && html.includes('&lt;img'));
  assert.ok(!html.includes('proposal-kebab'));
  const empty = await view({ pc: { job: job(), cards: [] }, pid: 5, money });
  assert.ok(empty.includes('No proposal on this job yet') && empty.includes('/field/proposals?project=5&amp;job=3'));
});

test('an editable active-job draft offers a revision-checked delete with confirmation', () => {
  const draft = card({ status: 'draft', revision: 3 });
  const item = menuItems(draft, { pid: 5, job: job(), perms: ALL }).find(i => i.key === 'delete');
  assert.equal(item.confirm, true);
  assert.deepEqual(item.post.fields, {project:5, job:3, action:'delete-proposal', id:draft.id, revision:3});
  assert.ok(!keys(draft, {job:job({trashed:true})}).includes('delete'));
  assert.ok(!keys(draft, {perms:{money_edit:false}}).includes('delete'));
});
