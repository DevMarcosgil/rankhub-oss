// GTM Harness — pure engine (src/gtm/engine.js): Dobson's coverage math,
// the offer-line builder, the 90-day counter, and the hard layer-gate
// state machine. No DB. Written failing-first (Dec 23, 2026).
import { test } from 'node:test';
import assert from 'node:assert/strict';

const {
  LAYERS, PLAYBOOKS, DEFAULT_SIGNALS, LAUNCH_CAMPAIGN,
  coverageMath, buildOfferLine, layerStates, dayCounter,
} = await import('../src/gtm/engine.js');

test('the five layers are Dobson\'s, in his exact order', () => {
  assert.deepEqual(LAYERS.map((l) => l.name), ['Foundation', 'Data', 'Orchestration', 'Activation', 'Measurement']);
  assert.equal(PLAYBOOKS.length, 10, 'the ten playbooks from the GTM Harness corpus');
  for (const p of PLAYBOOKS) assert.ok(LAYERS.some((l) => l.no === p.layer), `${p.name} maps to a real layer`);
});

test('coverage math: the mockup case — 3,500 accounts × 3 contacts, 30 inboxes at 25/day covers in 14 days', () => {
  const r = coverageMath({ tam: 3500, contactsPerAccount: 3, inboxes: 30, sendsPerInboxPerDay: 25 });
  assert.equal(r.totalContacts, 10500);
  assert.equal(r.dailySends, 750);
  assert.equal(r.daysToCover, 14);
  assert.equal(r.coversIn90, true);
  assert.equal(r.recyclesPer90, 6);
  assert.match(r.verdict, /Track 1/);
});

test('coverage math: an oversized TAM misses the 90-day rule and says what fixes it', () => {
  const r = coverageMath({ tam: 20000, contactsPerAccount: 3, inboxes: 10, sendsPerInboxPerDay: 25 });
  assert.equal(r.totalContacts, 60000);
  assert.equal(r.daysToCover, 240);
  assert.equal(r.coversIn90, false);
  assert.match(r.verdict, /inboxes|narrow/i);
});

test('coverage math: a follow-up sequence multiplies the sends needed', () => {
  const once = coverageMath({ tam: 1000, contactsPerAccount: 2, inboxes: 20, sendsPerInboxPerDay: 25 });
  const seq = coverageMath({ tam: 1000, contactsPerAccount: 2, inboxes: 20, sendsPerInboxPerDay: 25, touchesPerContact: 4 });
  assert.equal(once.daysToCover, 4);
  assert.equal(seq.daysToCover, 16);
  assert.equal(seq.sendsNeeded, 8000);
});

test('coverage math: zero or junk inputs never divide by zero', () => {
  const r = coverageMath({ tam: 0, contactsPerAccount: 0, inboxes: 0 });
  assert.equal(r.daysToCover, null);
  assert.equal(r.coversIn90, false);
});

test('offer line: the playbook formula, from ICP fields', () => {
  const line = buildOfferLine({
    who: 'solo operators', outcome: 'a business that runs from their files, not their memory',
    pain: 'paper forms and phone tag', timeframe: '90 days',
  });
  assert.equal(line, 'We help solo operators achieve a business that runs from their files, not their memory without paper forms and phone tag within 90 days.');
});

test('offer line: missing fields degrade honestly, never invent', () => {
  assert.equal(buildOfferLine({ who: 'roofers' }), 'We help roofers.');
  assert.equal(buildOfferLine({}), '');
  assert.equal(buildOfferLine(null), '');
});

const mk = (counts) => counts.map(([total, done], i) => ({ no: i + 1, total, done, overridden: false }));

test('gate: layer 2 is locked until layer 1 passes; layer 1 starts open', () => {
  const s = layerStates(mk([[8, 4], [7, 0], [6, 0], [8, 0], [6, 0]]));
  assert.equal(s[0].state, 'open');
  assert.equal(s[1].state, 'locked');
  assert.equal(s[4].state, 'locked');
});

test('gate: a layer passes only when every item is done, and passing opens the next', () => {
  const s = layerStates(mk([[8, 8], [7, 3], [6, 0], [8, 0], [6, 0]]));
  assert.equal(s[0].state, 'passed');
  assert.equal(s[1].state, 'open');
  assert.equal(s[2].state, 'locked');
});

test('gate: an empty layer never passes', () => {
  const s = layerStates(mk([[0, 0], [7, 0], [6, 0], [8, 0], [6, 0]]));
  assert.notEqual(s[0].state, 'passed');
  assert.equal(s[1].state, 'locked');
});

test('gate: an owner override opens exactly the overridden layer, not the ones after it', () => {
  const layers = mk([[8, 4], [7, 0], [6, 0], [8, 0], [6, 0]]);
  layers[2].overridden = true;
  const s = layerStates(layers);
  assert.equal(s[1].state, 'locked');
  assert.equal(s[2].state, 'open');
  assert.equal(s[2].overridden, true);
  assert.equal(s[3].state, 'locked', 'layer 4 still waits for layer 3 to pass');
});

test('90-day counter: not started, day 1, day 90', () => {
  assert.deepEqual(dayCounter({ startedOn: null }, '2026-12-23'), { started: false, day: 0, of: 90 });
  assert.deepEqual(dayCounter({ startedOn: '2026-12-23' }, '2026-12-23'), { started: true, day: 1, of: 90 });
  assert.equal(dayCounter({ startedOn: '2026-12-23' }, '2027-03-22').day, 90);
  assert.equal(dayCounter({ startedOn: '2026-12-23', targetDays: 30 }, '2027-01-21').of, 30);
});

test('launch seed: the real campaign — 35 steps, 14 already done, the real blockers named', () => {
  const items = LAUNCH_CAMPAIGN.layers.flatMap((l) => l.items);
  assert.equal(items.length, 35);
  assert.equal(items.filter((i) => i.done).length, 14);
  const labels = items.map((i) => i.label).join('\n');
  assert.match(labels, /Stripe pastes land in the vault/);
  assert.match(labels, /SMTP app password/);
  assert.match(labels, /PAID_SIGNUP/);
  assert.match(labels, /#381/);
  assert.match(labels, /DNC scrub/);
  assert.match(labels, /First-50-subscribers checkpoint/);
  assert.equal(LAUNCH_CAMPAIGN.name, 'Finish RankHub — HarnessBiz Launch');
  assert.match(LAUNCH_CAMPAIGN.offerLine, /turn their files into their own brain/);
});

test('default signals: the mockup matrix, hot to cold, with the stacking rule', () => {
  assert.equal(DEFAULT_SIGNALS.length, 5);
  assert.equal(DEFAULT_SIGNALS[0].heat, 'hot');
  assert.match(DEFAULT_SIGNALS[0].name, /quote \/ estimate/);
  assert.equal(DEFAULT_SIGNALS[4].heat, 'cold');
  assert.match(DEFAULT_SIGNALS.stackRule || '', /two warm signals/i);
});
