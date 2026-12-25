import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readStatusNotices } from '../src/field/status-notices.js';

test('public notices show upcoming work, open incidents and resolved history in time order', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'field-status-'));
  t.after(() => rm(dir,{ recursive:true, force:true }));
  const file = join(dir, 'notices.json');
  const notice = (kind,title,start,end) => ({kind,title,start,end,detail:'Public update',internal_note:'private'});
  await writeFile(file,JSON.stringify([
    notice('maintenance','Upgrade','2026-11-30T10:00:00Z','2026-11-30T11:00:00Z'),
    notice('incident','Open case','2026-11-28T18:00:00Z',null),
    notice('incident','Fixed last week','2026-11-21T10:00:00Z','2026-11-21T11:00:00Z'),
    notice('maintenance','Previous work','2026-11-22T10:00:00Z','2026-11-22T11:00:00Z')
  ]));
  const notices = await readStatusNotices(file,Date.parse('2026-11-29T12:00:00Z'));
  assert.deepEqual(notices.upcoming.map(n=>n.title),['Upgrade']);
  assert.deepEqual(notices.active.map(n=>n.title),['Open case']);
  assert.deepEqual(notices.history.map(n=>n.title),['Previous work','Fixed last week']);
  assert.doesNotMatch(JSON.stringify(notices),/private|internal_note/);
  const invalid = JSON.parse(await readFile(file, 'utf8'));
  invalid[0].end = 'yesterday';
  await writeFile(file,JSON.stringify(invalid));
  assert.equal((await readStatusNotices(file)).available,false);
});
