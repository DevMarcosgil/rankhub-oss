import test from 'node:test';
import assert from 'node:assert/strict';
import { rankCustomerQuestions, buildProofLibrary } from '../src/seo/aiseo-first-party.js';

test('groups the same explicit questions across records while keeping original wording', () => {
  const result = rankCustomerQuestions({
    kind: 'call', reviewed: '1', source: 'Approved short extracts', period: 'November',
    excerpts: 'a\tCan you repair only the flashing? Can you repair only the flashing?\n' +
      'b\tCan you repair only the flashing?\nc\tWe need a price. Do you work on slate?',
  });
  assert.equal(result.status, 'questions-ready');
  assert.equal(result.count, 3);
  assert.deepEqual(result.questions, [
    { question: 'Can you repair only the flashing?', records: 2 },
    { question: 'Do you work on slate?', records: 1 },
  ]);
  assert.doesNotMatch(result.copy, /We need a price/);
});

test('refuses private-looking identifiers, unapproved extracts and duplicate record references', () => {
  const baseline = { kind: 'review', reviewed: '1', source: 'Approved reviews', period: 'November' };
  for (const [excerpts, reviewed] of [
    ['a\tIs someone at customer@example.com?', '1'], ['a\tCan you call 859-555-0100?', '1'],
    ['a\tIs a roof repair possible?', ''], ['a\tOne?\na\tTwo?', '1'],
  ]) {
    const result = rankCustomerQuestions({ ...baseline, excerpts, reviewed });
    assert.equal(result.status, 'questions-gaps');
    assert.equal(result.copy, '');
  }
});

const sample = {
  title:'Valley leak', town:'Richmond', symptom:'Stain after wind-driven rain', cause:'Open valley seam',
  repair:'Repaired the seam', material:'Metal', completed:'2025-11-15', source:'Approved field summary',
  before:'https://images.example.com/valley-before.jpg', after:'https://images.example.com/valley-after.jpg',
};
const records = JSON.stringify([sample, {...sample,title:'Flashing', town:'Lexington', symptom:'Stain by chimney'}]);

test('proof library filters by case details and drafts only the matched records', () => {
  const result = buildProofLibrary({ records, query:'richmond stain', reviewed:'1' });
  assert.equal(result.status,'proof-ready');
  assert.equal(result.matches.length,1);
  assert.match(result.copy,/Open valley seam/);
  assert.match(result.copy,/valley-before.jpg/);
  assert.doesNotMatch(result.copy,/Lexington/);
  assert.equal(buildProofLibrary({ records, query:'slate', reviewed:'1' }).status,'proof-empty');
});

test('refuses duplicate photo references, guessed completion dates and malformed records', () => {
  for (const row of [{...sample, after:sample.before}, {...sample, completed:'2025-11-50'},
    {...sample, before:'https://images.example.com/img.jpg?token=private'}, {...sample, address:'Private'}]) {
    assert.equal(buildProofLibrary({ records:JSON.stringify([row]), reviewed:'1' }).status,'proof-gaps');
  }
});
