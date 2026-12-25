import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launchBrief } from '../public/launch-brief.js';

test('local brief generates a usable SEO handoff and normalizes a site to a public domain only', () => {
  const result = launchBrief({
    service: 'Floor refinishing', area: 'Peoria', name: 'Elm Works',
    rival: 'https://www.example.com/service?secret=private#thing', mode: 'agency',
  });
  for (const keyword of ['Floor refinishing', 'Peoria', 'Elm Works', 'www.example.com', 'client', 'read-only', 'license', 'report', 'handoff']) {
    assert.ok(result.includes(keyword), keyword);
  }
  assert.doesNotMatch(result, /secret|private|#thing/);
});
test('the launch brief never invents a competitor or tells an assistant to collect data without permission', () => {
  const text = launchBrief({ service: 'Repairs', area: 'Westside' });
  assert.match(text, /identify three/i);
  assert.match(text, /approval/i);
  assert.throws(() => launchBrief({ service: ' ', area: 'Here' }));
  for (const rival of ['http://127.0.0.1', 'file:///tmp', 'localhost', 'https://user:pass@demo.example', 'just words']) {
    assert.throws(() => launchBrief({ service: 'Repairs', area: 'Westside', rival }));
  }
});

test('missed calls use an illustrative count and the sourced rate, with whole-call rounding', async () => {
  const { missedCalls } = await import('../public/launch-brief.js');
  for (const [calls, count] of [['0',0],['50',7],['100',14],['25',4],['1',0],['5000',700]]) {
    assert.equal(missedCalls(calls),count);
  }
});

test('invalid counts never become a prediction or an old result', async () => {
  const { missedCalls } = await import('../public/launch-brief.js');
  for (const raw of ['', '  ', '-3', '5x', '1e2', '2.5', '500,000','1234567890', '٠١', null, {}, ['1']]) {
    assert.equal(missedCalls(raw),null);
  }
});
