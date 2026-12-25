import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRealtyTab } from '../src/books/realty-sheet-sync.js';

test('Realty sheet dry-run parser keeps row hints for missing keys and invalid values', () => {
  const master = parseRealtyTab('master', [
    ['Deal ID', 'Client Name'],
    ['', 'Client A'],
    ['', 'Client B'],
  ]);
  assert.equal(master.missingKeys, 2);
  assert.deepEqual(master.missingKeyRows, [2, 3]);

  const log = parseRealtyTab('deal_log', [
    ['Log ID', 'When', 'Deal ID', 'Event', 'Photos'],
    ['LOG-1', 'not-a-date', 'D-1', 'Status update', '1'],
  ]);
  assert.equal(log.records[0].rowHint, 2);
  assert.ok(log.records[0].fields.when.startsWith('\u001eINVALID:'));
});
