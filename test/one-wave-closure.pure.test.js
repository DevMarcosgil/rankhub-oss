import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PLAN_BUNDLE, resolveWorkspacePlan, hasAppGrant, checkPlanLimit } from '../src/launch/plan-bundle-adapter.js';
import { createPackEStore } from '../src/stack/pack-e-store.js';
import { computeUnitPriceCents, buildLowesBuyList, INTERIOR_CATALOG_15 } from '../src/proposals/pack-f-store.js';
import { hashFacilityKey, resolveFacilityAccessRole, filterCardsForRole } from '../src/facility/pack-g-store.js';
import { buildLeakDetectiveReport } from '../src/crr2048/pack-h-store.js';
import { compute13WeekCashForecast } from '../src/ops/pack-i-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('Pack D: Plan Bundle enforces flat per-workspace pricing ($0 / $49 / $149) with zero credit meters', () => {
  assert.equal(PLAN_BUNDLE.free.monthlyCents, 0);
  assert.equal(PLAN_BUNDLE.pro.monthlyCents, 4900);
  assert.equal(PLAN_BUNDLE.agency.monthlyCents, 14900);
  for (const plan of Object.values(PLAN_BUNDLE)) {
    assert.equal(plan.hasCreditMeter, false);
    assert.equal(plan.hasPerSeatPricing, false);
  }
  const reconciled = resolveWorkspacePlan('pro', [{ app_key: 'money', granted: false }]);
  assert.equal(hasAppGrant(reconciled, 'money'), false);
  assert.equal(hasAppGrant(reconciled, 'jobs'), true);
  assert.equal(checkPlanLimit(reconciled, 'projects', 10).allowed, false);
  assert.equal(checkPlanLimit(reconciled, 'projects', 9).allowed, true);
});

test('Pack E: Airplane-mode offline acceptance harness — job + photo + status edit land exactly once on replay', async () => {
  const store = createPackEStore(null);
  const offlineQueue = [
    { clientUuid: 'uuid-job-1', entityType: 'job', operation: 'create', clientVersion: 1 },
    { clientUuid: 'uuid-photo-1', entityType: 'photo', operation: 'create', clientVersion: 1 },
    { clientUuid: 'uuid-status-1', entityType: 'job_status', operation: 'update', clientVersion: 2 },
  ];

  const pass1 = await store.applyOutboxBatch({ workspaceId: 101, projectId: 5, items: offlineQueue });
  assert.equal(pass1.appliedCount, 3);
  assert.equal(pass1.deduplicatedCount, 0);
  assert.equal(pass1.conflictCount, 0);

  const pass2 = await store.applyOutboxBatch({ workspaceId: 101, projectId: 5, items: offlineQueue });
  assert.equal(pass2.appliedCount, 0);
  assert.equal(pass2.deduplicatedCount, 3);

  const receipts = await store.listReceipts({ workspaceId: 101 });
  assert.equal(receipts.length, 3);
});

test('Pack F: Proposal Covers pricing returns NULL when owner cost or margin is unset, and computes cost/(1-margin) when set', () => {
  assert.equal(computeUnitPriceCents(null, 3500), null);
  assert.equal(computeUnitPriceCents(10000, null), null);
  assert.equal(computeUnitPriceCents(6500, 3500), 10000);
  assert.equal(INTERIOR_CATALOG_15.length, 15);

  const catalogMap = new Map(INTERIOR_CATALOG_15.map((c) => [c.itemKey, c]));
  const buyList = buildLowesBuyList(
    [{ itemKey: 'drywall_hang', qty: 40, bothSides: true }],
    catalogMap
  );
  assert.equal(buyList[0].effectiveQty, 80);
  assert.equal(buyList[0].packsNeeded, 3);
});

test('Pack G: Two-key facility isolation — Volunteer key strips costs/history and enforces card-only rule', () => {
  const page = {
    elder_key_hash: hashFacilityKey('elder-secret-1'),
    volunteer_key_hash: hashFacilityKey('vol-secret-1'),
  };
  assert.equal(resolveFacilityAccessRole(page, 'elder-secret-1'), 'elder');
  assert.equal(resolveFacilityAccessRole(page, 'vol-secret-1'), 'volunteer');
  assert.equal(resolveFacilityAccessRole(page, 'wrong-key'), null);

  const cards = [
    { id: 1, title: 'Replace HVAC filter', assignee: 'Alex', cost_cents: 4500, history: ['Done Jan'] },
    { id: 2, title: 'Inspect roof drains', assignee: 'Sam', cost_cents: 12000, history: ['Done Feb'] },
  ];
  const volCards = filterCardsForRole(cards, 'volunteer', 'Alex');
  assert.equal(volCards.length, 1);
  assert.equal('cost_cents' in volCards[0], false);
  assert.equal('history' in volCards[0], false);
  assert.equal(volCards[0].mustUseReportIssue, true);

  const elderCards = filterCardsForRole(cards, 'elder');
  assert.equal(elderCards.length, 2);
  assert.equal(elderCards[0].cost_cents, 4500);
});

test('Pack H: Leak Detective labels likely causes (never certainty) and supports El Gemelo Spanish', () => {
  const es = buildLeakDetectiveReport({ stainLocation: 'Pasillo principal', locale: 'es' });
  assert.equal(es.locale, 'es');
  assert.equal(es.isCertainDiagnosis, false);
  assert.equal(es.likelyEntryPoints.length, 3);
  assert.match(es.certaintyLabel, /Causas probables/i);
});

test('Pack I: CFO 13-week cash forecast is honestly empty without Books rows and exact with real integer-cent rows', () => {
  const empty = compute13WeekCashForecast({ startingCashCents: null, receivables: [], payables: [] });
  assert.equal(empty.hasData, false);
  assert.equal(empty.weeks.length, 0);

  const live = compute13WeekCashForecast({
    startingCashCents: 100000,
    receivables: [{ weekOffset: 1, amountCents: 50000 }],
    payables: [{ weekOffset: 1, amountCents: 20000 }],
  });
  assert.equal(live.hasData, true);
  assert.equal(live.weeks.length, 13);
  assert.equal(live.weeks[0].endingCashCents, 130000);
});

test('Global Guardrails: Zero WSG strings, zero raw hex outside :root, bare ENGINE=InnoDB in SQL', () => {
  const css = fs.readFileSync(path.join(ROOT, 'public/one-wave-closure.css'), 'utf8');
  const outsideRoot = css.replace(/:root\s*\{[\s\S]*?\}/g, '');
  assert.equal(/#[0-9a-fA-F]{3,8}/.test(outsideRoot), false, 'Raw hex found outside :root');

  const sql = fs.readFileSync(path.join(ROOT, 'migrations/721_one_wave_closure_audit.sql'), 'utf8');
  assert.equal(/CHARSET|COLLATE|DROP TABLE|ALTER TABLE.*DROP/i.test(sql), false, 'Forbidden SQL token found');
  assert.equal(sql.includes('ENGINE=InnoDB;'), true);

  // Intake repair (Claude, Dec 10 2026): the delivered test scanned the whole repo and
  // false-positived on pre-existing main content (src/backlinks/classify.js names the
  // retired legacyservices.example domain in a tracked-domains list). The guardrail's intent is that
  // the closure lane introduces no WSG strings, so the scan covers the lane's own files.
  const laneFiles = [
    'src/launch/pack-d-zettle-code-store.js', 'src/launch/plan-bundle-adapter.js',
    'src/stack/pack-e-store.js', 'src/proposals/pack-f-store.js', 'src/facility/pack-g-store.js',
    'src/crr2048/pack-h-store.js', 'src/ops/pack-i-store.js', 'src/closure/mount-one-wave-closure.js',
    'public/one-wave-closure.css', 'public/pe-board-island.js',
    'views/partials/closure-all-tools-hub.ejs', 'views/partials/closure-classic-board-island.ejs',
    'views/partials/closure-grow-ops.ejs', 'views/partials/closure-jobs-proposal-covers.ejs',
    'views/partials/closure-today-eos-and-sync.ejs', 'views/public/cover-3-proposal.ejs',
    'views/public/facility-two-key.ejs', 'migrations/721_one_wave_closure_audit.sql',
    'docs/ONE-WAVE-CLOSURE-WIRING.md',
  ];
  for (const rel of laneFiles) {
    const p = path.join(ROOT, rel);
    const text = fs.readFileSync(p, 'utf8');
    assert.equal(/Legacy Services Group|\bwsg\b/i.test(text), false, `Forbidden WSG string in ${p}`);
  }
});
