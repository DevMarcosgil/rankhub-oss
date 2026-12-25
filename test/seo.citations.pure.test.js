// Citations tool pure suite: the Directory Tracker (migration 528) extended into the citation
// work queue the AEO dominance workflow runs — custom targets the closed catalog cannot hold,
// the workflow's status vocabulary (prepared / rejected on top of the tracker's), the listing
// copy packet, and the packet export text. Pure layer: src/seo/directories.js.
// Run one file at a time: node --test test/seo.citations.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DIRECTORY_CATALOG, TRACKER_STATUSES, canTransition, trackerCounts, mergeCatalog,
  validateTrackerUpdate, directoryEntry,
  CITATION_TYPES, CITATION_TYPE_LABELS, validateCitationTarget, citationPacketText, typeForCatalogEntry,
} from '../src/seo/directories.js';

test('citation types: directory / index / review / listing, each labelled', () => {
  assert.deepEqual([...CITATION_TYPES], ['directory', 'index', 'review', 'listing']);
  for (const t of CITATION_TYPES) assert.ok(CITATION_TYPE_LABELS[t], `no label for ${t}`);
});

test('status vocabulary: prepared and rejected join the tracker statuses', () => {
  assert.deepEqual([...TRACKER_STATUSES], ['not_started', 'prepared', 'filled', 'submitted', 'live', 'blocked', 'rejected']);
  // The workflow's moves: prepare a packet, submit it, get rejected, rework it.
  assert.equal(canTransition('not_started', 'prepared'), true);
  assert.equal(canTransition('prepared', 'submitted'), true);
  assert.equal(canTransition('prepared', 'filled'), true);
  assert.equal(canTransition('filled', 'prepared'), true); // one step back to correct
  assert.equal(canTransition('submitted', 'rejected'), true);
  assert.equal(canTransition('prepared', 'rejected'), true);
  assert.equal(canTransition('rejected', 'prepared'), true); // rework a rejection
  assert.equal(canTransition('rejected', 'not_started'), true);
  assert.equal(canTransition('live', 'rejected'), false); // a live listing is pulled via Blocked, never silently rejected
  assert.equal(canTransition('rejected', 'live'), false); // a rejection must be reworked, not jumped to live
});

test('trackerCounts: prepared and rejected counted over tracked entries', () => {
  const rows = [
    { domain: 'localaisource.com', status: 'prepared', listing_url: null, blocked_reason: null, notes: '', status_at: null, updated_at: null, display_name: 'LocalAISource', target_url: 'https://localaisource.com/signup', target_type: 'directory', copy_packet: 'packet', submitted_at: null },
    { domain: 'yelp.com', status: 'rejected', listing_url: null, blocked_reason: null, notes: '', status_at: null, updated_at: null },
  ];
  const merged = mergeCatalog(DIRECTORY_CATALOG, rows);
  const counts = trackerCounts(merged);
  assert.equal(counts.tracked, 2);
  assert.equal(counts.prepared, 1);
  assert.equal(counts.rejected, 1);
  assert.equal(counts.live, 0);
});

test('validateCitationTarget: name + http(s) URL + known type, domain derived from the URL', () => {
  const ok = validateCitationTarget({ name: 'The Agentic AI Index', url: 'https://theagenticaiindex.com/providers', type: 'index' });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value, { name: 'The Agentic AI Index', domain: 'theagenticaiindex.com', url: 'https://theagenticaiindex.com/providers', type: 'index' });
  const www = validateCitationTarget({ name: 'X', url: 'https://www.example.com/join', type: 'directory' });
  assert.equal(www.value.domain, 'example.com'); // www stripped, same rule as the catalog
  const defaulted = validateCitationTarget({ name: 'X', url: 'https://example.com/' });
  assert.equal(defaulted.value.type, 'directory'); // the common case needs no type picked
  assert.equal(validateCitationTarget({ url: 'https://example.com/', type: 'directory' }).ok, false); // no name
  assert.equal(validateCitationTarget({ name: 'X', url: 'not a url', type: 'directory' }).ok, false);
  assert.equal(validateCitationTarget({ name: 'X', url: 'ftp://example.com/', type: 'directory' }).ok, false);
  assert.equal(validateCitationTarget({ name: 'X', url: 'https://example.com/', type: 'billboard' }).ok, false);
});

test('mergeCatalog: a custom row becomes a target with its packet; catalog rows derive their type', () => {
  const rows = [
    { domain: 'theagenticaiindex.com', status: 'submitted', listing_url: null, blocked_reason: null, notes: 'awaiting follow-up', status_at: null, updated_at: null, display_name: 'The Agentic AI Index', target_url: 'https://theagenticaiindex.com/providers', target_type: 'index', copy_packet: 'Name: Workspace Owner', submitted_at: '2026-12-15 10:00:00' },
    { domain: 'yelp.com', status: 'not_started', listing_url: null, blocked_reason: null, notes: '', status_at: null, updated_at: null },
  ];
  const merged = mergeCatalog(DIRECTORY_CATALOG, rows);
  const custom = merged.find((e) => e.domain === 'theagenticaiindex.com');
  assert.ok(custom, 'custom target missing from the merged list');
  assert.equal(custom.custom, true);
  assert.equal(custom.tracked, true);
  assert.equal(custom.name, 'The Agentic AI Index');
  assert.equal(custom.url, 'https://theagenticaiindex.com/providers');
  assert.equal(custom.targetType, 'index');
  assert.equal(custom.copyPacket, 'Name: Workspace Owner');
  assert.ok(String(custom.submittedAt).startsWith('2026-12-15'));
  const yelp = merged.find((e) => e.domain === 'yelp.com');
  assert.equal(yelp.custom, false);
  assert.equal(yelp.targetType, 'review'); // review platform category -> review type
  assert.equal(typeForCatalogEntry(directoryEntry('houzz.com')), 'directory');
});

test('validateTrackerUpdate: type, packet and submitted date patches', () => {
  const entry = { domain: 'theagenticaiindex.com' };
  const cur = { status: 'prepared', listing_url: null, blocked_reason: null, notes: '', target_type: 'index', copy_packet: 'v1', submitted_at: null };
  const ok = validateTrackerUpdate(entry, cur, { status: 'submitted', copyPacket: 'v2', submittedAt: '2026-12-15' });
  assert.equal(ok.ok, true);
  assert.equal(ok.value.copyPacket, 'v2');
  assert.ok(String(ok.value.submittedAt).startsWith('2026-12-15'));
  assert.equal(validateTrackerUpdate(entry, cur, { targetType: 'billboard' }).ok, false);
  assert.equal(validateTrackerUpdate(entry, cur, { targetType: 'review' }).value.targetType, 'review');
  assert.equal(validateTrackerUpdate(entry, cur, { submittedAt: 'not-a-date' }).ok, false);
  assert.equal(validateTrackerUpdate(entry, cur, { submittedAt: '' }).value.submittedAt, null); // clearable
});

test('citationPacketText: the export block carries identity, state and the packet verbatim', () => {
  const e = {
    name: 'LocalAISource', domain: 'localaisource.com', url: 'https://localaisource.com/signup',
    targetType: 'directory', status: 'prepared', submittedAt: null, listingUrl: null,
    copyPacket: 'Step 1 Account: email ...\nStep 3 Profile: ...',
  };
  const text = citationPacketText(e);
  assert.match(text, /LocalAISource/);
  assert.match(text, /https:\/\/localaisource\.com\/signup/);
  assert.match(text, /Directory/);
  assert.match(text, /Prepared/);
  assert.match(text, /Step 1 Account: email \.\.\./);
  const live = citationPacketText({ ...e, status: 'live', listingUrl: 'https://localaisource.com/p/ai-my-pros', submittedAt: '2026-12-15' });
  assert.match(live, /Listing: https:\/\/localaisource\.com\/p\/ai-my-pros/);
  assert.match(live, /Submitted: 2026-12-15/);
});
