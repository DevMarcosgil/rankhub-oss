import test from 'node:test';
import assert from 'node:assert/strict';
import {planCitationBackups} from '../src/seo/aiseo-citation-backup.js';

const baseRow = {
  engine: 'Example Search',
  prompt: 'How can I detect a leak before the next storm?',
  observedOn: '2026-10-19',
  primaryUrl: 'https://example.test/Leak-FAQ?utm_id=demo#checklist',
  backupUrl: 'https://www.example.test/Leak-Guide',
  matchEvidence: 'The guide independently answers the same leak indicators with a checklist.',
  nextAction: 'Review the alternate checklist and record what would need updating.',
};
const plan = (...rows) => planCitationBackups({domain: 'WWW.Example.test', rows, now: '2026-11-30'});
const only = (...rows) => plan(...rows).entries[0];

test('makes an operator-evidenced draft candidate, without claiming it was verified', () => {
  const result = plan(baseRow);
  assert.deepEqual(result, {
    status: 'draft',
    issues: [],
    entries: [{
      engine: baseRow.engine, prompt: baseRow.prompt, observedOn: baseRow.observedOn,
      primaryUrl: 'https://example.test/Leak-FAQ', backupUrl: 'https://www.example.test/Leak-Guide',
      status: 'candidate', action: baseRow.nextAction, matchEvidence: baseRow.matchEvidence,
    }],
  });
  assert.equal(baseRow.primaryUrl, 'https://example.test/Leak-FAQ?utm_id=demo#checklist');
});

test('returns explicit next steps for missing observation, backup, or supporting evidence', () => {
  const blank = plan();
  assert.equal(blank.status, 'needs-review');
  assert.deepEqual(blank.entries, []);
  assert.match(blank.issues[0].message, /dated observed citation/);
  const rows = [{...baseRow, observedOn: '2026-02-29'}, {...baseRow, engine: 'Another Engine', backupUrl: ''},
    {...baseRow, engine: 'Third Engine', matchEvidence: ' ', nextAction: null}];
  const result = plan(...rows);
  assert.equal(result.status, 'needs-review');
  assert.deepEqual(result.entries.map(e => e.status), ['needs-observation', 'needs-backup', 'needs-evidence']);
  assert.deepEqual(result.issues.map(e => e.field), ['rows[0].observedOn', 'rows[1].backupUrl', 'rows[2].matchEvidence', 'rows[2].nextAction']);
  assert.ok(result.entries.every(e => e.action.length > 10));
  assert.equal(only({...baseRow, observedOn: '2026-12-01'}).status, 'needs-observation');
  assert.equal(only({...baseRow, observedOn: '2026-11-30'}).status, 'candidate');
});

test('normalizes same-resource aliases without broadening project host scope', () => {
  for (const backupUrl of [
    'http://www.example.test/Leak-FAQ?different=1#top',
    'https://example.test/Leak-FAQ/',
    'https://example.test/%4Ceak-FAQ',
    'https://example.test/Leak-FAQ/index.html',
    'https://www.example.test./one/../Leak-FAQ',
  ]) {
    assert.equal(only({...baseRow, backupUrl}).status, 'needs-backup', backupUrl);
  }
  assert.equal(only({...baseRow, backupUrl: 'https://example.test/Leak-FAQ-Details'}).status, 'candidate');
});

test('rejects any supplied cross-host or unsafe primary or backup URL without partial entries', () => {
  for (const bad of ['https://example.test.other.test/a', 'https://blog.example.test/a', 'https://outside.test/a',
    'https://user@example.test/a', 'https://@example.test/a', 'https://example.test:8443/a', '//example.test/a',
    'javascript:alert(1)', 'https://example.test\\bad', '/path', 'https://example.test/%xy']) {
    for (const field of ['primaryUrl', 'backupUrl']) {
      const result = plan(baseRow, {...baseRow, [field]: bad});
      assert.deepEqual([result.status, result.entries.length], ['invalid', 0], `${field} ${bad}`);
      assert.ok(result.issues.some(e => e.field === `rows[1].${field}`));
    }
  }
});

test('groups normalized engine, prompt and observed URL with latest observation, preserving distinct groups', () => {
  const latest = {...baseRow, engine: ' example search ', prompt: baseRow.prompt.toUpperCase(),
    observedOn: '2026-11-15', primaryUrl: 'http://www.example.test/Leak-FAQ/',
    backupUrl: 'https://example.test/Alternate-Checklist'};
  const alt = {...baseRow, prompt: 'A different prompt'};
  for (const result of [plan(baseRow, latest, alt), plan(latest, baseRow, alt)]) {
    assert.equal(result.entries.length, 2);
    assert.equal(result.entries[0].observedOn, '2026-11-15');
    assert.equal(result.entries[0].backupUrl, latest.backupUrl);
    assert.equal(result.entries[1].prompt, alt.prompt);
  }
  assert.equal(plan(baseRow, baseRow).entries.length, 1);
  assert.equal(plan(baseRow, latest, {...baseRow, backupUrl: 'https://example.test/Conflict'}).status, 'invalid');
});

test('bounds the input and explicitly rejects unusable project and review dates', () => {
  const tooMany = plan(...Array.from({length: 101}, () => baseRow));
  assert.deepEqual(tooMany.issues.map(x => x.field), ['rows']);
  for (const domain of ['localhost', '127.0.0.1', 'https://example.test', 'example.test/sub', 'example.test:443']) {
    const result = planCitationBackups({domain, rows: [baseRow], now: new Date('2026-12-01T00:00:00Z')});
    assert.equal(result.status, 'invalid');
    assert.deepEqual(result.issues.map(x => x.field), ['domain']);
  }
  assert.deepEqual(planCitationBackups({domain: 'example.test', rows: [baseRow], now: '2026-02-29'}).issues.map(x => x.field), ['now']);
});
