// Test-environment hardening. No product behavior: config may be imported before the helper
// (journey.ia.test.js does this via src/ia.js), and some runners resolve *.example.com to 198.18.0.1.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import { config } from '../src/config.js';
import { pinTestDatabase, stubHostChecker, ensureTestDb } from './helpers.js';
import { hostChecker } from '../src/engines/broken-links-guard.js';
import { isPrivateIp } from '../src/crm/webhooks.js';

const REFUSED = 'refused: private or internal address';

after(async () => {
  const { closePool } = await import('../src/db.js');
  await closePool().catch(() => {});
});

test('pinTestDatabase repairs a config snapshot taken before the helper set DATABASE_URL', () => {
  config.databaseUrl = '';
  assert.throws(() => new URL(config.databaseUrl), /Invalid URL/);
  pinTestDatabase(config);
  const u = new URL(config.databaseUrl);
  assert.equal(u.protocol, 'mysql:');
  assert.ok(u.pathname.length > 1);
  assert.equal(process.env.DATABASE_URL, config.databaseUrl);
});

test('ensureTestDb does not throw Invalid URL when config.databaseUrl was snapshotted empty', async () => {
  config.databaseUrl = '';
  try {
    await ensureTestDb();
  } catch (e) {
    assert.notEqual(e.message, 'Invalid URL', e.stack);
    if (/ECONNREFUSED|ENOTFOUND|connect/i.test(String(e.message))) return;
    throw e;
  }
  assert.match(config.databaseUrl, /^mysql:/);
});

test('hostChecker stub allows *.example.com fixtures and still refuses private addresses', async () => {
  assert.equal(isPrivateIp('198.18.0.1'), true, 'the product still refuses the benchmark range');
  assert.equal(isPrivateIp('203.0.113.10'), false, 'the fixture answer itself is not a private address');
  const bad = async () => [{ address: '198.18.0.1', family: 4 }];
  assert.equal(await hostChecker({ lookup: bad })('https://smtp.example.com/'), REFUSED);
  const previous = dns.promises.lookup;
  const restore = stubHostChecker({ lookup: bad });
  try {
    assert.equal(await hostChecker()('https://smtp.example.com/'), null);
    assert.equal(await hostChecker()('https://imap.example.com/'), null);
    assert.equal(await hostChecker()('https://169.254.169.254/'), REFUSED);
    assert.equal(await hostChecker()('https://10.0.0.5/'), REFUSED);
    assert.equal(await hostChecker()('https://metadata.google.internal/'), REFUSED);
    assert.equal(await hostChecker()('https://localhost/'), REFUSED);
    assert.equal(await hostChecker()('https://mail.customer.test/'), REFUSED, 'a non-fixture host still uses the resolver');
  } finally {
    restore();
    dns.promises.lookup = previous;
  }
});
