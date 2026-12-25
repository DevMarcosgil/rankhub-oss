// test/crm.pay-list-actions.pure.test.js - no database. The row action menus on the Payments
// Invoices & Estimates lists: which actions a document row offers, by kind, status and role.
// The rules mirror the document page (the editor is the source of truth for what may be done
// to a document); a list menu must never offer an action the document page would refuse.
import './helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { estimateRowActions, invoiceRowActions } = await import('../src/crm/pay-list-actions.js');

const keys = (list) => list.map((a) => a.key);
const both = { canEdit: true, canManage: true };
const viewer = { canEdit: false, canManage: false };

test('draft estimate: view, edit, pdf, mark sent, duplicate, convert, void, delete', () => {
  const a = estimateRowActions({ id: 5, status: 'draft', contact_id: 9, field_job_id: 44 }, both);
  assert.deepEqual(keys(a), ['view', 'edit', 'pdf', 'job', 'send', 'duplicate', 'convert', 'void', 'delete']);
  const send = a.find((x) => x.key === 'send');
  assert.equal(send.type, 'post'); assert.equal(send.action, 'finalize');
  const del = a.find((x) => x.key === 'delete');
  assert.equal(del.action, 'delete-estimate'); assert.equal(del.danger, true); assert.ok(del.confirm);
});

test('draft estimate without a job has no job link', () => {
  const a = estimateRowActions({ id: 5, status: 'draft', contact_id: 9, field_job_id: null }, both);
  assert.ok(!keys(a).includes('job'));
});

test('sent estimate: no edit, no delete; mark accepted and convert offered', () => {
  const a = estimateRowActions({ id: 6, status: 'sent', contact_id: 9 }, both);
  assert.ok(!keys(a).includes('edit'));
  assert.ok(!keys(a).includes('delete'));
  assert.ok(keys(a).includes('accept'));
  assert.ok(keys(a).includes('convert'));
});

test('accepted estimate: convert is the primary action; no delete, no send; void stays (the document page allows it)', () => {
  const a = estimateRowActions({ id: 7, status: 'accepted', contact_id: 9 }, both);
  const conv = a.find((x) => x.key === 'convert');
  assert.ok(conv && conv.primary === true);
  assert.ok(!keys(a).includes('delete'));
  assert.ok(keys(a).includes('void'));
  assert.ok(!keys(a).includes('send'));
});

test('invoiced estimate: locked down to view, pdf and duplicate', () => {
  const a = estimateRowActions({ id: 8, status: 'invoiced', contact_id: 9 }, both);
  assert.deepEqual(keys(a), ['view', 'pdf', 'duplicate']);
});

test('declined estimate: delete returns, convert and void do not', () => {
  const a = estimateRowActions({ id: 9, status: 'declined', contact_id: 9 }, both);
  assert.ok(keys(a).includes('delete'));
  assert.ok(!keys(a).includes('convert'));
});

test('void estimate: view and pdf only', () => {
  const a = estimateRowActions({ id: 10, status: 'void', contact_id: 9 }, both);
  assert.deepEqual(keys(a), ['view', 'pdf']);
});

test('a viewer role gets no write actions on estimates', () => {
  const a = estimateRowActions({ id: 5, status: 'draft', contact_id: 9 }, viewer);
  assert.deepEqual(keys(a), ['view', 'pdf']);
});

test('draft invoice: edit and issue offered, no record payment', () => {
  const a = invoiceRowActions({ id: 3, status: 'draft', contact_id: 4 }, both);
  assert.ok(keys(a).includes('edit'));
  const issue = a.find((x) => x.key === 'issue');
  assert.ok(issue && issue.action === 'finalize');
  assert.ok(!keys(a).includes('record-payment'));
});

test('issued invoice: record payment and send offered, no edit, no issue', () => {
  const a = invoiceRowActions({ id: 4, status: 'issued', contact_id: 4 }, both);
  assert.ok(keys(a).includes('record-payment'));
  assert.ok(keys(a).includes('send'));
  assert.ok(!keys(a).includes('edit'));
  assert.ok(!keys(a).includes('issue'));
});

test('partial invoice keeps record payment; paid invoice loses it and copy-to-estimate stays', () => {
  const part = invoiceRowActions({ id: 5, status: 'partial', contact_id: 4 }, both);
  assert.ok(keys(part).includes('record-payment'));
  const paid = invoiceRowActions({ id: 6, status: 'paid', contact_id: 4 }, both);
  assert.ok(!keys(paid).includes('record-payment'));
  assert.ok(!keys(paid).includes('send'));
  assert.ok(keys(paid).includes('copy-to-estimate'));
  assert.ok(keys(paid).includes('duplicate'));
});

test('void invoice: no actions at all from the additions', () => {
  const a = invoiceRowActions({ id: 7, status: 'void', contact_id: 4 }, both);
  assert.deepEqual(keys(a), []);
});

test('duplicate carries the document own contact, so the copy lands on the same customer', () => {
  const a = estimateRowActions({ id: 5, status: 'draft', contact_id: 42 }, both);
  const dup = a.find((x) => x.key === 'duplicate');
  assert.equal(dup.action, 'duplicate');
  assert.deepEqual(dup.fields, { contact_id: '42' });
});
