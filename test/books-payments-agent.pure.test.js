// G-25 Payments Agent (pure): deterministic match scoring, chase draft wording, dedupe
// keys — and the no-send proof: the agent's own sources contain no send / finalize /
// payment / ledger-post path at all.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as agent from '../src/books/payments-agent.js';

test('match score: exact amount + same supplier clears the threshold', () => {
  const s = agent.scoreBillPoMatch({ party: 'ABC Supply', balance_cents: 45000, job_id: 7 }, { supplier: 'abc supply', total_cents: 45000, job_id: 7 });
  assert.equal(s.score, 100);
  assert.equal(s.exactAmount, true);
  assert.ok(s.reasons.length >= 3);
});

test('match score: exact amount alone scores 60 and still proposes', () => {
  const s = agent.scoreBillPoMatch({ party: 'Other Co', balance_cents: 45000 }, { supplier: 'ABC Supply', total_cents: 45000 });
  assert.equal(s.score, 60);
  assert.ok(s.score >= agent.MATCH_THRESHOLD);
});

test('match score: same supplier with a far-off amount does not propose', () => {
  const s = agent.scoreBillPoMatch({ party: 'ABC Supply', balance_cents: 10000 }, { supplier: 'ABC Supply', total_cents: 90000 });
  assert.ok(s.score < agent.MATCH_THRESHOLD, `score ${s.score} must stay under threshold`);
});

test('match score: near amount + same supplier proposes, near amount alone does not', () => {
  const near = agent.scoreBillPoMatch({ party: 'ABC Supply', balance_cents: 44900 }, { supplier: 'ABC Supply', total_cents: 45000 });
  assert.ok(near.score >= agent.MATCH_THRESHOLD);
  const nearAlone = agent.scoreBillPoMatch({ party: 'Other Co', balance_cents: 44900 }, { supplier: 'ABC Supply', total_cents: 45000 });
  assert.ok(nearAlone.score < agent.MATCH_THRESHOLD);
});

test('chase draft text names the party, balance, days late and invoice number — as a draft', () => {
  const t = agent.chaseDraftText({ party: 'Bob Roe', balance_cents: 112000, age_days: 24, number: 'INV-9' });
  assert.ok(t.includes('Bob Roe'));
  assert.ok(t.includes('$1120.00'));
  assert.ok(t.includes('24 days past due'));
  assert.ok(t.includes('INV-9'));
});

test('dedupe keys are stable per source', () => {
  assert.equal(agent.dedupeKeyFor.charges(5, 9), agent.dedupeKeyFor.charges(5, 9));
  assert.notEqual(agent.dedupeKeyFor.charges(5, 9), agent.dedupeKeyFor.charges(5, 10));
  assert.equal(agent.dedupeKeyFor.chase('invoice', 3), 'chase:invoice:3');
  assert.equal(agent.dedupeKeyFor.match('bill', 3, 8), 'match:bill:3:po:8');
});

test('normalizeParty folds case and punctuation', () => {
  assert.equal(agent.normalizeParty('ABC Supply, Inc.'), agent.normalizeParty('abc supply inc'));
});

test('NO-SEND PROOF: agent + tool sources contain no send/finalize/payment/ledger-post path', () => {
  const banned = [
    /pay\.finalize/, /\bfinalize\s*\(/, /sendDocument/, /sendInvoice/, /recordPayment/,
    /queueMoneyMessage/, /sendMail/, /sendEmail/, /sendSms/, /sendMessage/,
    /ledger\.post/, /markArPaid/, /markApPaid/, /setDunningStatus/, /stripe/i, /twilio/i,
    /from ['"]\.\.\/crm\/email-out/, /from ['"]\.\.\/crm\/campaign-run/,
  ];
  for (const f of ['src/books/payments-agent.js', 'src/tools/books-payments-agent.js']) {
    const src = fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    for (const rx of banned) assert.ok(!rx.test(src), `${f} must not match ${rx}`);
  }
});
