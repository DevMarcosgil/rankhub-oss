import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  dueMonthsOf,
  periodKeyOf,
  periodLabelOf,
  isRuleDue,
  easternYearMonth,
  frequencyKeyOf,
  hashAccessKey,
  keyMatches,
  facilityCookieValue,
  facilityCookieRead,
} from '../src/field/maintenance.js';
import {
  DEFAULT_FACILITY_SETTINGS,
  resolveFacilitySettings,
  settingsLayerFromInput,
  orgKeyOf,
  facilityPreviewToken,
  facilityPreviewTier,
} from '../src/field/facility-settings.js';
import { slugFromFacilityHost, installBeattyvilleHostRouting } from '../src/routes/facility-public.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

// Ported from PR #774 (gemini/facility-maintenance-pack-v2) in the Dec 9 reconciliation:
// the operational layer (rules/seeder/console/equipment/settings) landed on main as
// migrations 713/714 + src/field/maintenance.js + src/field/facility-settings.js +
// the field/facility tool. The PR's facility-public.js rewrite was NOT ported (it
// dropped installBeattyvilleHostRouting); only its slugFromFacilityHost helper was.

test('Facility Maintenance Pack: due-rule cadence, spawn-once period lock, and Eastern wall time', () => {
  assert.equal(frequencyKeyOf('Yearly, spring'), 'yearly');
  assert.equal(frequencyKeyOf('Quarterly'), 'quarterly');
  assert.deepEqual(dueMonthsOf({ due_months: '[3,9]', frequency: 'yearly' }), [3, 9]);
  assert.equal(periodKeyOf({ year: 2026, month: 12 }), '2026-12');
  assert.equal(periodLabelOf({ year: 2027, month: 4 }, 'quarterly'), 'Q2 2027');

  const rule = { active: 1, frequency: 'semiannual', due_months: '[3,9]', last_generated_period: null };
  assert.equal(isRuleDue(rule, { year: 2027, month: 3 }), true);
  assert.equal(isRuleDue({ ...rule, last_generated_period: '2027-03' }, { year: 2027, month: 3 }), false);
  assert.equal(isRuleDue({ ...rule, last_generated_period: '2027-03' }, { year: 2027, month: 9 }), true);
  assert.deepEqual(easternYearMonth(new Date('2027-01-01T04:30:00Z')), { year: 2026, month: 12 });
});

test('Facility Maintenance Pack: two-key SHA-256 hashing, cookie invalidation on rotation, and subdomain host parser', () => {
  const page = { slug: 'beattyville', elder_key_hash: hashAccessKey('elder-key-2026'), volunteer_key_hash: hashAccessKey('vol-key-2026') };
  assert.equal(keyMatches(page.elder_key_hash, 'elder-key-2026'), true);
  assert.equal(keyMatches(page.elder_key_hash, 'vol-key-2026'), false);

  const elderCookie = facilityCookieValue(page, 'elder', 0);
  assert.deepEqual(facilityCookieRead(page, elderCookie), { s: 'beattyville', t: 'elder', u: 0 });
  assert.equal(facilityCookieRead({ ...page, elder_key_hash: hashAccessKey('rotated') }, elderCookie), null);

  assert.equal(slugFromFacilityHost('sample-facility.verticalagent.app'), 'sample-facility');
  assert.equal(slugFromFacilityHost('sample-facility.verticalagent.app:3000'), 'sample-facility');
  assert.equal(slugFromFacilityHost('www.verticalagent.app'), null);
  assert.equal(slugFromFacilityHost('ops.example.com'), null);
});

test('Facility Maintenance Pack: page-builder layer resolution, sanitization, and signed preview links', () => {
  const resolved = resolveFacilitySettings(
    { theme: { primary: '#1d4ed8' }, show_bid: false },
    { theme: { primary: '#111111', accent: '#2563eb' }, layout: 'classic-list' }
  );
  assert.equal(resolved.theme.primary, '#1d4ed8');
  assert.equal(resolved.theme.accent, '#2563eb');
  assert.equal(resolved.theme.background, DEFAULT_FACILITY_SETTINGS.theme.background);
  assert.equal(resolved.layout, 'classic-list');
  assert.equal(resolved.show_bid, false);

  const layer = settingsLayerFromInput({ primary: '#0f172a', tab_open: ['0', '1'], tab_inventory: ['0'] });
  assert.equal(layer.tabs.open, true);
  assert.equal(layer.tabs.inventory, false);
  assert.equal(orgKeyOf('Beattyville'), 'beattyville');

  const page = { slug: 'beattyville', elder_key_hash: 'a'.repeat(64), volunteer_key_hash: 'b'.repeat(64) };
  const token = facilityPreviewToken(page, 'elder');
  assert.equal(facilityPreviewTier(page, token), 'elder');
  assert.equal(facilityPreviewTier({ ...page, elder_key_hash: 'c'.repeat(64) }, token), null);
});

test('Facility Maintenance Pack: reconciliation invariants and strict guardrails on the ported files', () => {
  // The PR broke CI by dropping this export; the port must keep it.
  assert.equal(typeof installBeattyvilleHostRouting, 'function');
  assert.equal(typeof slugFromFacilityHost, 'function');

  const filesToCheck = [
    'migrations/713_facility_maintenance.sql',
    'migrations/714_facility_page_builder.sql',
    'src/field/maintenance.js',
    'src/field/facility-settings.js',
    'src/routes/facility-public.js',
    'views/tools/field-facility.ejs',
  ];
  for (const rel of filesToCheck) {
    const text = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    assert.ok(!/3900\s+Sample/i.test(text), `Wrong v1 address in ${rel}`);
    if (rel === 'migrations/714_facility_page_builder.sql' || rel === 'views/tools/field-facility.ejs') assert.ok(/100 Facility Way, Sampletown, KY 40001/.test(text), `Beattyville address missing in ${rel}`); // 713 is pure schema; maintenance.js reads the address from BEATTYVILLE_FACILITY
    assert.ok(!/Legacy Services Group|\bWSG\b/i.test(text), `Forbidden WSG reference in ${rel}`);
    assert.ok(!/\bonclick\s*=|\bonchange\s*=/i.test(text), `Inline JS handler in ${rel}`); // onsubmit confirm() dialogs are the established field-view pattern; click/change handlers are not
  }
  // The facility view keeps the card-only rule in front of the coordinator.
  const view = fs.readFileSync(path.join(repoRoot, 'views/tools/field-facility.ejs'), 'utf8');
  assert.match(view, /Volunteers perform ONLY the assigned task card as written/);
});
