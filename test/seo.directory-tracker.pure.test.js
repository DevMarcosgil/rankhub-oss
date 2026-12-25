// Directory Tracker pure suite: catalog composition (78 citation sources + 14 gap targets = 92,
// no duplicates), search/filter, status transitions, counts and update validation.
// Run one file at a time: node --test test/seo.directory-tracker.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CITATION_SOURCES } from '../src/seo/citations.js';
import {
  DIRECTORY_CATALOG, DIRECTORY_CATEGORIES, GAP_DIRECTORY_SOURCES, VERIFIED_TARGETS,
  directoryEntry, searchCatalog, mergeCatalog, trackerCounts,
  TRACKER_STATUSES, canTransition, validateTrackerUpdate, listingUrlOk,
} from '../src/seo/directories.js';

test('catalog: 78 citation sources + 14 gap targets = 92, deduped by domain', () => {
  assert.equal(CITATION_SOURCES.length, 78);
  assert.equal(GAP_DIRECTORY_SOURCES.length, 14);
  assert.equal(DIRECTORY_CATALOG.length, 92);
  assert.equal(new Set(DIRECTORY_CATALOG.map((e) => e.domain)).size, 92);
  for (const s of CITATION_SOURCES) assert.ok(directoryEntry(s.domain), `citation source ${s.domain} missing from catalog`);
});

test('verified targets: 17 total, 14 new to the catalog, 3 already in the 78', () => {
  assert.equal(VERIFIED_TARGETS.length, 17);
  const citationDomains = new Set(CITATION_SOURCES.map((s) => s.domain));
  const fresh = VERIFIED_TARGETS.filter((t) => !citationDomains.has(t.domain));
  assert.equal(fresh.length, 14);
  assert.deepEqual(VERIFIED_TARGETS.filter((t) => citationDomains.has(t.domain)).map((t) => t.domain).sort(), ['bbb.org', 'chamberofcommerce.com', 'yellowpages.com']);
  for (const t of VERIFIED_TARGETS) {
    const e = directoryEntry(t.domain);
    assert.ok(e?.verifiedTarget, `${t.domain} not flagged as a verified target`);
    assert.equal(e.competitorsLinked, t.competitors);
  }
});

test('catalog entries: shape, categories, and honest empty fields on the gap targets', () => {
  for (const e of DIRECTORY_CATALOG) {
    assert.ok(DIRECTORY_CATEGORIES.includes(e.category), `${e.domain} has unknown category ${e.category}`);
    assert.equal(e.url, `https://${e.domain}/`);
    assert.ok(e.signup && e.name && e.tier >= 1);
  }
  assert.equal(DIRECTORY_CATALOG.filter((e) => e.category === 'roofing-specific').length, 12); // 6 locators in the 78 + 6 gap targets
  const gap = directoryEntry('therooferlist.com');
  assert.equal(gap.cost, null); // not documented by the deep run — left empty, never guessed
  assert.equal(gap.address, null);
  assert.equal(gap.accountRequired, null);
  const yp = directoryEntry('yellowpages.com'); // already in the 78: keeps the richer catalog record
  assert.equal(yp.cost, 'freemium');
  assert.equal(yp.address, 'hideable');
  assert.equal(yp.competitorsLinked, 4);
});

test('searchCatalog: text, category, cost, tier and target filters', () => {
  assert.ok(searchCatalog(DIRECTORY_CATALOG, { q: 'roofer' }).some((e) => e.domain === 'therooferlist.com'));
  assert.ok(searchCatalog(DIRECTORY_CATALOG, { q: 'ROOFINGCONTRACTORDIRECTORY' }).some((e) => e.domain === 'roofingcontractordirectory.com'));
  assert.equal(searchCatalog(DIRECTORY_CATALOG, { category: 'roofing-specific' }).length, 12);
  assert.ok(searchCatalog(DIRECTORY_CATALOG, { cost: 'paid' }).every((e) => e.cost === 'paid'));
  assert.ok(searchCatalog(DIRECTORY_CATALOG, { tier: 1 }).every((e) => e.tier === 1));
  assert.equal(searchCatalog(DIRECTORY_CATALOG, { targetsOnly: true }).length, 17);
  assert.equal(searchCatalog(DIRECTORY_CATALOG, { q: 'no-such-directory-xyz' }).length, 0);
});

test('mergeCatalog + status filter + trackerCounts', () => {
  const rows = [
    { domain: 'therooferlist.com', status: 'live', listing_url: 'https://therooferlist.com/Acme Roofing', blocked_reason: null, notes: '', status_at: null, updated_at: null },
    { domain: 'bbb.org', status: 'submitted', listing_url: null, blocked_reason: null, notes: '', status_at: null, updated_at: null },
    { domain: 'yelp.com', status: 'blocked', listing_url: null, blocked_reason: 'needs owner login', notes: '', status_at: null, updated_at: null },
    { domain: 'angi.com', status: 'filled', listing_url: null, blocked_reason: null, notes: '', status_at: null, updated_at: null },
  ];
  const merged = mergeCatalog(DIRECTORY_CATALOG, rows);
  assert.equal(merged.length, 92);
  assert.equal(merged[0].verifiedTarget, true); // targets sort first
  assert.deepEqual(trackerCounts(merged), { tracked: 4, live: 1, submitted: 1, filled: 1, prepared: 0, pending: 0, blocked: 1, rejected: 0 });
  assert.equal(searchCatalog(merged, { status: 'live' }).length, 1);
  assert.equal(searchCatalog(merged, { status: 'blocked' })[0].domain, 'yelp.com');
  const untracked = merged.find((e) => e.domain === 'houzz.com');
  assert.equal(untracked.tracked, false);
  assert.equal(untracked.status, 'not_started');
});

test('canTransition: the status state machine', () => {
  assert.equal(canTransition('not_started', 'filled'), true);
  assert.equal(canTransition('not_started', 'live'), true); // already live when first tracked
  assert.equal(canTransition('filled', 'submitted'), true);
  assert.equal(canTransition('submitted', 'live'), true);
  assert.equal(canTransition('submitted', 'filled'), true); // bounced back one step
  assert.equal(canTransition('live', 'blocked'), true); // listing pulled: blocked with the reason
  assert.equal(canTransition('live', 'filled'), true);
  assert.equal(canTransition('live', 'submitted'), false);
  assert.equal(canTransition('live', 'not_started'), false);
  assert.equal(canTransition('blocked', 'live'), true);
  assert.equal(canTransition('filled', 'filled'), false); // no-op is not a move
  assert.equal(canTransition('bogus', 'live'), false);
  assert.equal(canTransition('filled', 'bogus'), false);
  // Extended by the Citations tool (migration 814): 'prepared' and 'rejected' join the list —
  // the full vocabulary is pinned in test/seo.citations.pure.test.js.
  assert.deepEqual([...TRACKER_STATUSES], ['not_started', 'prepared', 'filled', 'submitted', 'live', 'blocked', 'rejected']);
});

test('validateTrackerUpdate: blocked needs a reason, live needs its URL on the directory domain', () => {
  const entry = directoryEntry('yelp.com');
  assert.equal(validateTrackerUpdate(entry, null, { status: 'blocked' }).ok, false);
  assert.equal(validateTrackerUpdate(entry, null, { status: 'blocked', blockedReason: 'owner login needed' }).ok, true);
  assert.equal(validateTrackerUpdate(entry, null, { status: 'live' }).ok, false);
  assert.equal(validateTrackerUpdate(entry, null, { status: 'live', listingUrl: 'https://www.yelp.com/biz/Acme Roofing' }).ok, true);
  assert.equal(validateTrackerUpdate(entry, null, { status: 'live', listingUrl: 'https://example.com/biz/x' }).ok, false);
  assert.equal(validateTrackerUpdate(entry, { status: 'live', listing_url: 'https://www.yelp.com/biz/x' }, { status: 'submitted' }).ok, false); // live -> submitted refused
  const meta = validateTrackerUpdate(entry, { status: 'filled', listing_url: null }, { notes: 'form half done' });
  assert.equal(meta.ok, true); // same-status metadata edit
  assert.equal(meta.value.notes, 'form half done');
  assert.equal(listingUrlOk('yelp.com', 'https://yelp.com/biz/x'), true);
  assert.equal(listingUrlOk('yelp.com', 'https://notyelp.com/biz/x'), false);
  assert.equal(listingUrlOk('yelp.com', 'ftp://yelp.com/x'), false);
});
