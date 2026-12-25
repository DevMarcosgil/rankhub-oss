// One live DataForSEO smoke. Runs only with RUN_LIVE=1 and prints the measured cost.
// Uses the cheapest useful call (Labs keywords_for_site, limit 5). Budget: <= $0.10.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables } from './helpers.js';

if (process.env.RUN_LIVE !== '1') {
  test('live smoke skipped (set RUN_LIVE=1)', { skip: true }, () => {});
} else {
  // Read creds line-by-line from ~/.openclaw/secrets.env if not in env (never printed).
  const secrets = path.join(os.homedir(), '.openclaw', 'secrets.env');
  if ((!process.env.DATAFORSEO_LOGIN || !process.env.DATAFORSEO_PASSWORD) && fs.existsSync(secrets)) {
    for (const line of fs.readFileSync(secrets, 'utf8').split(/\r?\n/)) {
      const m = /^\s*(DATAFORSEO_LOGIN|DATAFORSEO_PASSWORD)\s*=\s*(.*?)\s*$/.exec(line);
      if (m) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
  const ok = await dbAvailable();
  const { call, items, balance } = await import('../src/data/dataforseo.js');
  const { PLANS } = await import('../src/plans.js');
  before(async () => { if (!ok) throw new Error('test DB unavailable'); await resetTables(); });
  after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

  test('live: keywords_for_site returns rows and costs <= $0.10', async () => {
    const b0 = await balance();
    const r = await call('dataforseo_labs/google/keywords_for_site/live', { target: 'acmeroofing.example', location_code: 2840, language_code: 'en', limit: 5, filters: ['keyword_info.search_volume', '>', 0] }, { workspaceId: null, plan: PLANS.internal, force: true, ttlDays: 30 });
    console.log(`LIVE cost=$${r.cost} cached=${r.cached} items=${items(r).length} balance_before=$${b0.balance}`);
    assert.ok(r.cost <= 0.1, `cost ${r.cost} over budget`);
    assert.ok(Array.isArray(items(r)));
  });
}
