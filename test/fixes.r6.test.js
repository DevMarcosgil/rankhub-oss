// test/fixes.r6.test.js — the 2026-10-05 fixes from the two-axis code review that have no better home:
// log redaction of every public token path, one live registration per SEO gap tool, migrations 110/111 replay-safe,
// and 111's table landing as InnoDB utf8mb4 on a fresh install (so no 112 is needed).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import { dbAvailable } from './helpers.js';

const ok = await dbAvailable();
const { buildApp, redactUrl } = await import('../src/app.js');
const { q, closePool, isResumable } = await import('../src/db.js');
const { getTool } = await import('../src/tools/registry.js');
before(() => { if (!ok) throw new Error('test DB unavailable'); });
after(async () => { await closePool(); });

const TOK = 'a'.repeat(32);

test('redactUrl masks every public token path and drops the query string', () => {
  const cases = {
    [`/sign/${TOK}`]: '/sign/[redacted]', [`/sign/${TOK}/file`]: '/sign/[redacted]/file',
    [`/p/${TOK}/proposal.pdf`]: '/p/[redacted]/proposal.pdf', [`/c/${TOK}`]: '/c/[redacted]',
    [`/ics/${TOK}.ics`]: '/ics/[redacted]', [`/g/${TOK}/download/4`]: '/g/[redacted]/download/4',
    [`/s/${TOK}`]: '/s/[redacted]', [`/r/${TOK}?print=1`]: '/r/[redacted]', [`/b/${TOK}`]: '/b/[redacted]',
    [`/d/${TOK}`]: '/d/[redacted]', [`/f/${TOK}`]: '/f/[redacted]', [`/u/${TOK}`]: '/u/[redacted]',
    [`/w/${TOK}`]: '/w/[redacted]', [`/o/${TOK}.gif`]: '/o/[redacted]', [`/auth/magic/${TOK}`]: '/auth/magic/[redacted]',
    [`/share/list/${TOK}`]: '/share/list/[redacted]', [`/reports/share/${TOK}`]: '/reports/share/[redacted]',
    // r7: every other bearer-token route in src/routes (grep ':token' / ':code' / ':file').
    [`/hooks/in/${TOK}`]: '/hooks/in/[redacted]', [`/l/${TOK}?k=abc`]: '/l/[redacted]',
    [`/share/map-rank/${TOK}`]: '/share/map-rank/[redacted]', [`/reports/share/${TOK}/csv`]: '/reports/share/[redacted]/csv',
    [`/b/${TOK}/manage/7`]: '/b/[redacted]/manage/7', [`/c/${TOK}/change-order.pdf`]: '/c/[redacted]/change-order.pdf',
    [`/p/${TOK}/report.pdf`]: '/p/[redacted]/report.pdf', [`/r/${TOK}/thumb/3`]: '/r/[redacted]/thumb/3',
    [`/g/${TOK}/upload`]: '/g/[redacted]/upload', [`/sign/${TOK}#x`]: '/sign/[redacted]',
    // Belt and braces: a 32+ hex segment on any path, including one no prefix above names.
    [`/future/${TOK}/x`]: '/future/[redacted]/x', [`/future/${'b'.repeat(64)}.json`]: '/future/[redacted].json',
  };
  for (const [url, want] of Object.entries(cases)) assert.equal(redactUrl(url), want, url);
  assert.equal(redactUrl('/field/board?project=1'), '/field/board', 'authenticated paths keep their path');
  assert.equal(redactUrl('/seo/keyword-gap'), '/seo/keyword-gap');
  assert.equal(redactUrl('/showcase/3'), '/showcase/3');
});

test('the request logger writes redacted URLs (no token reaches the log)', async () => {
  const lines = [];
  const stream = new Writable({ write(chunk, _e, cb) { lines.push(String(chunk)); cb(); } });
  const app = await buildApp({ logger: { level: 'info', stream } });
  try {
    for (const p of ['sign', 'p', 'c']) await app.inject({ method: 'GET', url: `/${p}/${TOK}/no-such-page` });
    await app.inject({ method: 'GET', url: `/ics/${TOK}.ics/x` });
  } finally { await app.close(); }
  const log = lines.join('');
  assert.ok(/\[redacted\]/.test(log), 'request lines were logged');
  assert.equal(log.includes(TOK), false, 'no token in the log');
});

test('seo/compare-domains, keyword-gap and backlink-gap are registered once (the copy that runs)', () => {
  const dir = path.join(import.meta.dirname, '..', 'src', 'tools');
  for (const key of ['seo/compare-domains', 'seo/keyword-gap', 'seo/backlink-gap']) {
    const hits = fs.readdirSync(dir).filter((f) => f.endsWith('.js')).filter((f) => fs.readFileSync(path.join(dir, f), 'utf8').includes(`registerTool('${key}'`));
    assert.deepEqual(hits, [key === 'seo/backlink-gap' ? 'seo-links.js' : 'seo-domain.js'], key);
    assert.equal(typeof getTool(key)?.handler, 'function', `${key} still has a handler`);
  }
});

test('migrations 110 and 111 are replay-safe after a crash (reviewed list; files unchanged)', () => {
  const dir = path.join(import.meta.dirname, '..', 'migrations');
  for (const f of ['110_ui_mode_timezone.sql', '111_simple_profiles.sql']) assert.equal(isResumable(fs.readFileSync(path.join(dir, f), 'utf8'), f), true, f);
});

test('fresh install: simple_profiles (111, no ENGINE/charset clause) is InnoDB utf8mb4, so no 112 fix is needed', async () => {
  const t = (await q("SELECT engine AS e, table_collation AS c FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'simple_profiles'"))[0];
  assert.ok(t, 'simple_profiles exists');
  assert.equal(String(t.e || t.ENGINE), 'InnoDB');
  assert.match(String(t.c || t.TABLE_COLLATION), /^utf8mb4_/);
});
