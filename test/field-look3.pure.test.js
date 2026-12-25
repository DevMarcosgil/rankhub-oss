// Field look, part 3 (2026-11-01, Roofr pattern): the Proposals page head is the title with one tab per status group
// (count in the label) and a primary "New proposal" pill; the old "All (3) Open (1) ..." link row under the search is gone.
// Clean-room: layout copied, labels and colours RankHub's. No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { proposalHeadTabs, GROUPS } from '../src/field/proposal-lists.js';

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('proposalHeadTabs: one tab per group with its count, the current group active, the other filters kept in every href', () => {
  const counts = { all: 7, open: 3, draft: 2, sent: 1, won: 3, lost: 1, expired: 0 };
  const tabs = proposalHeadTabs({ pid: 4, query: { group: 'won', q: 'smith', sort: 'amount', dir: 'desc', view: 'table' }, job: 12, counts });
  assert.equal(tabs.length, GROUPS.length);
  assert.deepEqual(tabs.map((t) => t.label), ['All (7)', 'Open (3)', 'Drafts (2)', 'Out for signature (1)', 'Won (3)', 'Lost (1)', 'Expired (0)']);
  assert.deepEqual(tabs.map((t) => t.active), [false, false, false, false, true, false, false]);
  const won = new URL(tabs[4].href, 'https://x.example');
  assert.equal(won.pathname, '/field/proposals');
  assert.deepEqual(Object.fromEntries(won.searchParams), { project: '4', job: '12', q: 'smith', group: 'won', sort: '-amount', view: 'table' });
  // defaults: "All" is active with no group; empty filters are left out of the address
  const plain = proposalHeadTabs({ pid: 4, query: { group: 'all', q: '', sort: 'created', dir: 'desc', view: 'cards' }, job: null, counts });
  assert.equal(plain[0].active, true);
  assert.equal(plain[2].href, '/field/proposals?project=4&group=draft&sort=-created&view=cards');
  assert.equal(proposalHeadTabs({ pid: 4, query: { group: 'customer', sort: 'customer', dir: 'asc' }, counts: {} })[0].label, 'All (0)');
});

test('proposals handler: head with the group tabs and the New proposal pill; the link row under the search is gone', () => {
  const src = read('src/tools/field-roofr.js');
  const start = src.indexOf("registerTool('field/proposals'");
  const handler = src.slice(start, src.indexOf('registerTool(', start + 10));
  for (const s of ["head: { title: 'Proposals'", 'proposalHeadTabs(', "href: '#new-proposal'", 'primary: true']) assert.ok(handler.includes(s), s);
  const partial = read('views/partials/field-proposals-list.ejs');
  assert.ok(!partial.includes('lh-groups'), 'the status link row is replaced by the head tabs');
  assert.ok(partial.includes('data-lh-view="cards"'), 'the Cards / Table switch stays');
  assert.ok(read('views/tools/field-proposals.ejs').includes('id="new-proposal"'), 'the New proposal pill scrolls to the form');
});
