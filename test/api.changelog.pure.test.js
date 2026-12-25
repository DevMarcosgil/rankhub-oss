// test/api.changelog.pure.test.js — no database. The public developer changelog parser
// (src/api/changelog.js): Keep-a-Changelog sections become version + title + bullets, the
// preamble is skipped, and the caps keep the public answer small.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseChangelog } from '../src/api/changelog.js';

test('parses versioned sections with titles and bullets', () => {
  const md = ['# Changelog', '', 'Preamble text.', '', '## [Unreleased]', '- [Claude] A thing in progress.', '', '## [2026.11.29] - Big day', '- Shipped the photos API.', '- Fixed a bug.', '', '## November 2026: insurance-class estimates', '- **Estimates.** Reads like insurance.'].join('\n');
  const s = parseChangelog(md);
  assert.equal(s.length, 3);
  assert.deepEqual(s[0], { version: 'Unreleased', title: null, bullets: ['[Claude] A thing in progress.'] });
  assert.equal(s[1].version, '2026.11.29');
  assert.equal(s[1].title, 'Big day');
  assert.equal(s[1].bullets.length, 2);
  assert.equal(s[2].version, 'November 2026');
  assert.equal(s[2].title, 'insurance-class estimates');
});

test('empty and heading-only input produce no sections', () => {
  assert.deepEqual(parseChangelog(''), []);
  assert.deepEqual(parseChangelog('# Only a title\n\nNo sections here.'), []);
});
