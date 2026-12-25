// GTM Executors Phase 2, Lane B — pure measurement: the reply classifier
// scored against the golden dataset, the rate math, and the verdict
// thresholds. No DB, no I/O beyond reading the fixture + own sources.
//   node scripts/quiet.mjs -- node --test test/gtm-measure.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { classifyReply, LABELS } = await import('../src/gtm/reply-classifier.js');
const { computeRates, proposeVerdict } = await import('../src/gtm/measure.js');

const golden = JSON.parse(readFileSync(new URL('./fixtures/gtm-reply-golden.json', import.meta.url), 'utf8'));

test('golden dataset: >=44 cases, every label covered, >=5 per label, >=8 stop', () => {
  assert.ok(Array.isArray(golden) && golden.length >= 44, `dataset has ${golden.length} cases`);
  const counts = {};
  const seenIds = new Set();
  for (const c of golden) {
    assert.ok(c.id && !seenIds.has(c.id), `unique id ${c.id}`);
    seenIds.add(c.id);
    assert.ok(typeof c.text === 'string' && c.text.length > 0, `${c.id} has text`);
    assert.ok(LABELS.includes(c.label), `${c.id} label '${c.label}' is a real label`);
    counts[c.label] = (counts[c.label] || 0) + 1;
  }
  for (const label of LABELS) assert.ok((counts[label] || 0) >= 5, `${label} has >=5 cases (has ${counts[label] || 0})`);
  assert.ok(counts.stop >= 8, `stop has >=8 cases (has ${counts.stop})`);
  console.log(`golden dataset: ${golden.length} cases`, counts);
});

test('classifier: labels are exactly the seven, output is {label, reason}', () => {
  assert.deepEqual([...LABELS].sort(), ['negative', 'other', 'out-of-office', 'positive', 'question', 'stop', 'wrong-person']);
  const r = classifyReply('Sounds good, call me tomorrow');
  assert.ok(LABELS.includes(r.label));
  assert.equal(typeof r.reason, 'string');
  assert.ok(r.reason.length > 0);
  assert.equal(classifyReply('').label, 'other');
  assert.equal(classifyReply(null).label, 'other');
});

test('classifier vs golden dataset: accuracy >= 0.90 and ZERO stop cases classified positive', () => {
  const misses = [];
  const perLabel = {};
  let correct = 0;
  for (const c of golden) {
    const got = classifyReply(c.text).label;
    perLabel[c.label] = perLabel[c.label] || { total: 0, correct: 0, misses: [] };
    perLabel[c.label].total += 1;
    if (got === c.label) { correct += 1; perLabel[c.label].correct += 1; }
    else { misses.push(`${c.id}: expected ${c.label}, got ${got} — "${c.text}"`); perLabel[c.label].misses.push(`${c.id}->${got}`); }
    if (c.label === 'stop') assert.notEqual(got, 'positive', `STOP case ${c.id} classified positive: "${c.text}"`);
  }
  const accuracy = correct / golden.length;
  console.log(`classifier accuracy: ${accuracy.toFixed(4)} (${correct}/${golden.length})`);
  for (const [label, s] of Object.entries(perLabel)) console.log(`  ${label}: ${s.correct}/${s.total}${s.misses.length ? ` misses: ${s.misses.join(', ')}` : ''}`);
  if (misses.length) console.log('misses:\n' + misses.join('\n'));
  assert.ok(accuracy >= 0.90, `accuracy ${accuracy.toFixed(4)} < 0.90`);
});

test('classifier priority: stop beats positive and negative wording', () => {
  assert.equal(classifyReply('Stop texting me, not interested').label, 'stop');
  assert.equal(classifyReply('STOP').label, 'stop');
  assert.equal(classifyReply('Unsubscribe me please').label, 'stop');
  assert.notEqual(classifyReply('Sounds interesting but stop emailing this address').label, 'positive');
});

test('computeRates: exact fractions on seeded arrays, per-send rate when sends given', () => {
  const replies = [
    { label: 'positive' }, { label: 'positive' }, { label: 'positive' },
    { label: 'question' }, { label: 'negative' }, { label: 'stop' },
    { label: 'out-of-office' }, { label: 'other' },
  ];
  const r = computeRates(replies);
  assert.equal(r.totalReplies, 8);
  assert.equal(r.counts.positive, 3);
  assert.equal(r.counts['wrong-person'], 0);
  assert.equal(r.positiveReplyRate, 3 / 8);
  assert.equal(r.positivePerSend, null);
  const withSends = computeRates(replies, 200);
  assert.equal(withSends.positivePerSend, 3 / 200);
  assert.equal(withSends.replyRatePerSend, 8 / 200);
  assert.equal(withSends.sends, 200);
  // Raw strings and {text} objects are classified on the way in.
  const mixed = computeRates(['Yes, let\'s talk', { text: 'STOP' }, 'What does it cost?']);
  assert.equal(mixed.totalReplies, 3);
  assert.equal(mixed.counts.positive, 1);
  assert.equal(mixed.counts.stop, 1);
  assert.equal(mixed.counts.question, 1);
  // Empty input never divides by zero.
  const empty = computeRates([]);
  assert.equal(empty.totalReplies, 0);
  assert.equal(empty.positiveReplyRate, 0);
});

test('proposeVerdict: thresholds at the boundaries', () => {
  // Exactly at target with enough replies -> graduate.
  assert.equal(proposeVerdict({ rate: 0.05, target: 0.05, totalReplies: 20, minReplies: 20 }).verdict, 'graduate');
  // Above target -> graduate.
  assert.equal(proposeVerdict({ rate: 0.09, target: 0.05, totalReplies: 40, minReplies: 20 }).verdict, 'graduate');
  // Just below target but within the hold band (>= 75% of target) -> hold.
  assert.equal(proposeVerdict({ rate: 0.049, target: 0.05, totalReplies: 40, minReplies: 20 }).verdict, 'hold');
  assert.equal(proposeVerdict({ rate: 0.0375, target: 0.05, totalReplies: 40, minReplies: 20 }).verdict, 'hold');
  // Just below the hold band -> kill.
  assert.equal(proposeVerdict({ rate: 0.0374, target: 0.05, totalReplies: 40, minReplies: 20 }).verdict, 'kill');
  assert.equal(proposeVerdict({ rate: 0, target: 0.05, totalReplies: 100, minReplies: 20 }).verdict, 'kill');
  // Too few replies -> insufficient-data, whatever the rate says.
  assert.equal(proposeVerdict({ rate: 0, target: 0.05, totalReplies: 19, minReplies: 20 }).verdict, 'insufficient-data');
  assert.equal(proposeVerdict({ rate: 1, target: 0.05, totalReplies: 3, minReplies: 20 }).verdict, 'insufficient-data');
  // Exactly minReplies is sufficient.
  assert.notEqual(proposeVerdict({ rate: 0, target: 0.05, totalReplies: 20, minReplies: 20 }).verdict, 'insufficient-data');
});

test('proposeVerdict: no north-star target set -> insufficient-data, never a manufactured graduate', () => {
  // Phase 2 integration (D5): a missing target must not read as 0 —
  // every rate "beats" 0, which would fabricate a graduate proposal
  // out of a config gap.
  assert.equal(proposeVerdict({ rate: 0.5, target: null, totalReplies: 100, minReplies: 20 }).verdict, 'insufficient-data');
  assert.equal(proposeVerdict({ rate: 0.5, target: undefined, totalReplies: 100, minReplies: 20 }).verdict, 'insufficient-data');
  assert.equal(proposeVerdict({ rate: 0.5, target: 0, totalReplies: 100, minReplies: 20 }).verdict, 'insufficient-data');
  assert.match(proposeVerdict({ rate: 0.5, target: null, totalReplies: 100 }).evidence.why, /No north-star target/);
});

test('proposeVerdict: a proposal object only — verdict + evidence, no mutation surface', () => {
  const v = proposeVerdict({ rate: 0.02, target: 0.05, totalReplies: 50, minReplies: 20 });
  assert.deepEqual(Object.keys(v).sort(), ['evidence', 'verdict']);
  assert.equal(v.evidence.rate, 0.02);
  assert.equal(v.evidence.target, 0.05);
  assert.equal(v.evidence.totalReplies, 50);
  assert.equal(v.evidence.minReplies, 20);
  // The module itself must carry no DB writes / status mutation anywhere.
  for (const f of ['../src/gtm/measure.js', '../src/gtm/reply-classifier.js']) {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.ok(!/from\s+['"][^'"]*db\.js['"]/.test(src), `${f} imports no db`);
    assert.ok(!/\b(INSERT|UPDATE|DELETE)\b/.test(src), `${f} contains no SQL writes`);
  }
});
