import assert from 'node:assert/strict';
import { test } from 'node:test';
import { draftEvidenceGuide } from '../src/seo/aiseo-evidence-guides.js';

const run = (kind, entries, extra = {}) => draftEvidenceGuide({
  kind, title:'Example guide', geography:'Example region', reviewed:'1', entries:JSON.stringify(entries), ...extra,
}, '2026-11-30');
const guide = { title:'Check the source', detail:'Verify the current provider instructions.', source:'https://example.com/guide', asOf:'2026-11-01' };

test('storm archive maintains dated chronological evidence and source URLs', () => {
  const result = run('storm', [guide, {...guide, title:'An older event', asOf:'2026-06-30'}]);
  assert.equal(result.status,'guide-ready');
  assert.match(result.copy,/2026-06-30[\s\S]*2026-11-01/);
  assert.match(result.copy,/https:\/\/example.com\/guide/);
});

test('catalog guides group under supplied grade or skill and reject unknown columns', () => {
  const base = { ...guide, group:'Grade 3 fractions' };
  assert.match(run('catalog', [base]).copy, /Grade 3 fractions/);
  assert.equal(run('catalog',[{...base,student:'Private'}]).status,'guide-gaps');
  assert.equal(run('catalog',[base,{...base}]).status,'guide-gaps');
});

test('travel and claim guide drafts enforce relevant evidence and verifiable source shape', () => {
  assert.match(run('gorge', [{...guide, group:'Spring'}]).copy, /Spring/);
  assert.match(run('claim', [guide]).copy, /1\. Check the source/);
  for (const input of [
    {...guide, source: 'https://user:pass@example.com/guide'},
    {...guide, source: 'https://example.com/a?token=secret'},
    {...guide, asOf:'2026-12-01'},
  ]) assert.equal(run('claim', [input]).status,'guide-gaps');
  assert.equal(run('claim', [guide],{ reviewed:'' }).status,'guide-gaps');
});
