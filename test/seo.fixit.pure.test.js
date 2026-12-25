// SEO Fix-it planning (pure): channels, fingerprints, insertion parsing, before → after plans.
// No DB, no network — the DB/apply behavior is pinned in test/seo.fixit.db.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildQueue } from '../src/seo/optimizer.js';
import { fingerprint, channelFor, parseInsertions, planFor, slugOf } from '../src/seo/fixit.js';

const ctrAction = {
  type: 'ctr-rewrite', page: 'https://acmeroofing.example/repair', query: 'roof repair richmond ky',
  title: 'Rewrite the title/meta for /repair',
  fix: { kind: 'title-meta-draft', currentTitle: 'Repair', currentMeta: null, draftTitles: ['Roof Repair Richmond Ky | Acme Roofing', 'Roof Repair in Richmond, KY — Fast, Guaranteed'], draftMeta: 'Roof repair in Richmond, KY.' },
};

test('channels: WP-deliverable kinds get a channel; the rest stay draft-only with a reason', () => {
  assert.equal(channelFor(ctrAction).channel, 'wp-title-meta');
  assert.equal(channelFor({ fix: { kind: 'internal-link-insertions' } }).channel, 'wp-internal-links');
  assert.equal(channelFor({ fix: { kind: 'content-brief' } }).channel, 'wp-content-draft');
  assert.equal(channelFor({ fix: { kind: 'answer-block' } }).channel, 'wp-content-draft');
  const cons = channelFor({ fix: { kind: 'consolidation-plan' } });
  assert.equal(cons.channel, 'draft-only');
  assert.match(cons.draftOnlyReason, /redirect/);
  const audit = channelFor({ fix: { kind: 'audit-fix' } });
  assert.equal(audit.channel, 'draft-only');
  assert.match(audit.draftOnlyReason, /Site Audit/);
  assert.equal(channelFor({ fix: { kind: 'something-new' } }).channel, 'draft-only');
});

test('fingerprints: stable for the same fix, different when the fix or the project changes', () => {
  const a = fingerprint(2, ctrAction);
  assert.equal(a, fingerprint(2, JSON.parse(JSON.stringify(ctrAction))), 'same queue action, same fingerprint');
  assert.notEqual(a, fingerprint(3, ctrAction), 'per project');
  const changed = { ...ctrAction, fix: { ...ctrAction.fix, draftTitles: ['A Different Title | Acme Roofing'] } };
  assert.notEqual(a, fingerprint(2, changed), 'a changed draft is a new fix');
  assert.match(a, /^[0-9a-f]{64}$/);
});

test('insertions: the optimizer draft lines parse into donor → target → anchor', () => {
  const q = buildQueue({
    queryPages: [{ query: 'roof repair richmond ky', page: 'https://acmeroofing.example/repair', clicks: 12, impressions: 900, ctr: 0.013, position: 6.2 }],
    pages: [], brand: 'Acme Roofing',
    inlinks: [{ page: 'https://acmeroofing.example/repair', inlinks: 0 }],
    topPages: ['https://acmeroofing.example/gutters', 'https://acmeroofing.example/'],
  });
  const orphan = q.find((a) => a.type === 'internal-links');
  assert.ok(orphan, 'fixture produces an orphan action');
  const insertions = parseInsertions(orphan.fix);
  assert.ok(insertions.length >= 1);
  assert.equal(insertions[0].target, 'https://acmeroofing.example/repair');
  assert.equal(insertions[0].anchor, 'roof repair richmond ky');
  assert.ok(insertions.every((i) => i.donor.startsWith('https://acmeroofing.example')));
  assert.deepEqual(parseInsertions({ draft: 'no structured lines here' }), []);
});

test('plans: title/meta shows the exact before → after the apply will write', () => {
  const plan = planFor(ctrAction);
  assert.deepEqual(plan.before, ['Title: Repair', 'Meta description: (none found)']);
  assert.equal(plan.after[0], 'Title: Roof Repair Richmond Ky | Acme Roofing');
  assert.equal(plan.after[1], 'Meta description: Roof repair in Richmond, KY.');
  assert.match(plan.after[2], /Alternate drafted titles/);
});

test('plans: content briefs deliver their draft text; draft-only kinds still show the draft', () => {
  const brief = planFor({ fix: { kind: 'content-brief', draft: 'Target query: x\nAdd a section.' } });
  assert.deepEqual(brief.before, ['Nothing in WordPress for this fix yet.']);
  assert.deepEqual(brief.after, ['Target query: x', 'Add a section.']);
  const cons = planFor({ fix: { kind: 'consolidation-plan', draft: 'Keep /a as the page for "x".' } });
  assert.deepEqual(cons.after, ['Keep /a as the page for "x".']);
});

test('slugOf: last path segment, home page has none', () => {
  assert.equal(slugOf('https://acmeroofing.example/repair'), 'repair');
  assert.equal(slugOf('https://acmeroofing.example/services/roof-repair/'), 'roof-repair');
  assert.equal(slugOf('https://acmeroofing.example/'), '');
  assert.equal(slugOf('not a url'), '');
});
