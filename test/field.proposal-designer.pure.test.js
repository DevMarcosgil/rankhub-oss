// Proposal Designer — pure tests: the page catalogue speaks plainly, the AI prompt carries the honesty floor,
// and the AI reply cleanup strips fences and caps length. No database, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PAGE_CHOICES, PAGE_BLURBS, AI_PAGE_TOPICS, buildAiPagePrompt, cleanAiPage } from '../src/field/proposal-designer.js';

test('page catalogue: every addable section type has a plain-words card, including the PDF upload', () => {
  const types = PAGE_CHOICES.map(c => c.type);
  for (const t of ['text', 'intro', 'photos', 'report', 'terms', 'warranty', 'pdf']) assert.ok(types.includes(t), t);
  for (const c of PAGE_CHOICES) { assert.ok(c.label.length > 2); assert.ok(c.blurb.length > 20, c.type + ' blurb explains itself'); }
  for (const t of ['cover', 'estimate', 'text', 'photos', 'report', 'terms', 'warranty', 'pdf']) assert.ok(PAGE_BLURBS[t], t + ' blurb');
});

test('AI topics: the standard pages a contractor asks for, warranty topic forbids inventing a length', () => {
  assert.deepEqual(AI_PAGE_TOPICS.map(t => t.key), ['why-us', 'process', 'about', 'warranty', 'next', 'care']);
  const warranty = AI_PAGE_TOPICS.find(t => t.key === 'warranty');
  assert.match(warranty.instruction, /Do NOT state any number of years/);
});

test('buildAiPagePrompt: topic, custom instruction, or null when neither', () => {
  const byTopic = buildAiPagePrompt({ topicKey: 'process' });
  assert.match(byTopic.content, /our process/i);
  assert.match(byTopic.system, /No prices/);
  assert.equal(byTopic.topic_label, 'Our process');
  const custom = buildAiPagePrompt({ instruction: 'A page about protecting the yard' });
  assert.match(custom.content, /protecting the yard/);
  assert.equal(buildAiPagePrompt({}), null);
  assert.equal(buildAiPagePrompt({ topicKey: 'nope' }), null);
});

test('cleanAiPage: strips code fences and caps at the rich-text limit', () => {
  assert.equal(cleanAiPage('```markdown\nHello **there**\n```'), 'Hello **there**');
  assert.equal(cleanAiPage('  plain  '), 'plain');
  assert.equal(cleanAiPage('x'.repeat(9000)).length, 8000);
});
