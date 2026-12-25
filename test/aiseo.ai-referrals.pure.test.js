// AISEO-021 — AI referral tracking: per-engine classification + conversion summary. Pure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyAiSource, summarizeAiReferrals, aiVsSite } from '../src/engines/ai-referrals.js';

test('classifyAiSource splits the channel-ai lump per engine', () => {
  assert.equal(classifyAiSource('chatgpt.com'), 'chatgpt');
  assert.equal(classifyAiSource('openai.com'), 'chatgpt');
  assert.equal(classifyAiSource('perplexity.ai'), 'perplexity');
  assert.equal(classifyAiSource('gemini.google.com'), 'gemini');
  assert.equal(classifyAiSource('claude.ai'), 'claude');
  assert.equal(classifyAiSource('copilot.microsoft.com'), 'copilot');
  assert.equal(classifyAiSource('you.com'), 'other-ai');
  assert.equal(classifyAiSource('google'), null);
  assert.equal(classifyAiSource(''), null);
});

test('summarizeAiReferrals aggregates per engine with shares and conversion rates', () => {
  const s = summarizeAiReferrals([
    { sessionSource: 'chatgpt.com', landingPage: '/roof-repair', sessions: 40, totalUsers: 35, conversions: 4 },
    { sessionSource: 'chatgpt.com', landingPage: '/cost', sessions: 10, totalUsers: 9, conversions: 2 },
    { sessionSource: 'perplexity.ai', landingPage: '/roof-repair', sessions: 10, totalUsers: 8, conversions: 0 },
    { sessionSource: 'google', landingPage: '/', sessions: 999, totalUsers: 1, conversions: 1 },
  ]);
  assert.equal(s.total.sessions, 60);
  assert.equal(s.total.conversions, 6);
  assert.equal(s.total.conversionRate, 10);
  assert.equal(s.unclassifiedSessions, 999);
  const cg = s.engines.find((e) => e.key === 'chatgpt');
  assert.equal(cg.sessions, 50);
  assert.equal(cg.share, 83.3);
  assert.equal(cg.conversionRate, 12);
  const top = s.topPages[0];
  assert.equal(top.page, '/roof-repair');
  assert.equal(top.sessions, 50);
  assert.match(top.engines, /ChatGPT/);
  assert.match(top.engines, /Perplexity/);
});

test('aiVsSite computes share and lift from measured totals only', () => {
  const s = summarizeAiReferrals([{ sessionSource: 'chatgpt.com', landingPage: '/', sessions: 50, totalUsers: 40, conversions: 5 }]);
  const vs = aiVsSite(s, { sessions: 1000, conversions: 20 });
  assert.equal(vs.aiShareOfSessions, 5);
  assert.equal(vs.aiConversionRate, 10);
  assert.equal(vs.siteConversionRate, 2);
  assert.equal(vs.lift, 5);
  assert.equal(aiVsSite(s, null), null);
  assert.equal(aiVsSite({ total: { sessions: 0, conversionRate: null } }, { sessions: 10, conversions: 0 }), null);
});
