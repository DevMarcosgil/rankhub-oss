import test from 'node:test';
import assert from 'node:assert/strict';
import { buildStormReceipt, buildRoofPassport, buildLeakDetectiveHypothesis, buildVerdictFirstDoc, getElGemeloCopy } from '../src/crr2048/crr-2048-engine.js';
import { mountPackH } from '../src/crr2048/mount-pack-h.js';

test('CRR 2048 concepts honor Ship Dark, likely-cause disclaimer, zero marketing fluff, and bilingual ES/EN', () => {
  const sr = buildStormReceipt({ propertyAddress: '100 Main', stormName: 'April Hail' });
  assert.equal(sr.ship_dark, true);
  assert.equal(buildRoofPassport({ propertyId: 5 }).transferable_on_sale, true);
  const ld = buildLeakDetectiveHypothesis({ stainLocation: 'Hallway', roofSlopeFeatures: ['Chimney flashing', 'Pipe boot', 'Valley', 'Ridge'] });
  assert.equal(ld.likely_entry_points.length, 3);
  assert.equal(ld.is_certainty, false);
  assert.equal(buildVerdictFirstDoc({ findings: ['Cracked boot'] }).marketing_sections, 0);
  assert.equal(getElGemeloCopy('es').title, 'El Gemelo del Techo');
  assert.equal(getElGemeloCopy('en').title, 'The Roof Twin');
});

test('Pack H routes enforce 401 unauthenticated and 404 cross-workspace isolation', async () => {
  const routes = new Map();
  mountPackH({ get: (p, h) => routes.set(`GET ${p}`, h), post: (p, h) => routes.set(`POST ${p}`, h) }, { getScope: (r) => r._scope });
  const run = async (k, req) => {
    let statusCode = 200; let payload = null;
    const reply = { code(c) { statusCode = c; return this; }, send(p) { payload = p; return p; } };
    await routes.get(k)(req, reply);
    return { statusCode, payload };
  };
  assert.equal((await run('POST /api/crr2048/storm-receipt', { _scope: null })).statusCode, 401);
  const p = await run('POST /api/crr2048/passport', { _scope: { workspaceId: 1 }, body: { propertyId: 42 } });
  assert.equal((await run('GET /api/crr2048/passport/:id', { _scope: { workspaceId: 2 }, params: { id: p.payload.id } })).statusCode, 404);
});
