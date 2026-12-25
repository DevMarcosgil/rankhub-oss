// Batch 6 (classic crawl fixes, 2026-12-20) — the three S2 singles, adjudicated
// from source:
//  a) /field/companycam-plus/* — the plugin file is ship-dark BY DESIGN
//     (self-gates on FIELD_COMPANYCAM_PLUS) but was never registered in
//     app.js at all, so the flag could never take effect and every route
//     404'd even with the flag on. Fix: config key + gated mount, the same
//     pattern CompanyCam Pro uses. These assertions fail on the old tree.
//  b) /account/support-access 403 for the owner — BY DESIGN (guard in
//     src/access-w16.js: only designated support logins may use it). The
//     contract assertions below pin that intent so nobody "fixes" it open.
//  c) /onboarding/contractor 404 — the route exists and is owner-gated, but
//     every handler 404s while CONTRACTOR_ONBOARDING is off. Enabling it is
//     the pending Day-1 onboarding decision, not a crawl fix; the contract
//     assertions pin the gate so the state stays explicit.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const app = readFileSync(new URL('../src/app.js', import.meta.url), 'utf8');
const config = readFileSync(new URL('../src/config.js', import.meta.url), 'utf8');
const access = readFileSync(new URL('../src/access-w16.js', import.meta.url), 'utf8');
const setup = readFileSync(new URL('../src/routes/contractor-setup.js', import.meta.url), 'utf8');

test('companycam-plus plugin is registered behind its flag (was: never mounted)', () => {
  assert.match(config, /companycamPlus:\s*env\.FIELD_COMPANYCAM_PLUS === '1'/,
    'config exposes the FIELD_COMPANYCAM_PLUS flag');
  assert.match(app, /companyCamPlusPlugin/,
    'app.js imports/registers the plus plugin');
  assert.match(app, /config\.companycamPlus/,
    'the mount is gated on the config flag (0 routes while off)');
});

test('support-access stays restricted to designated support logins (by design)', () => {
  assert.match(access, /guardSessionForSupport/, 'the support guard exists');
  assert.match(access, /This login is not a support login\./, 'non-support logins get the honest 403');
});

test('contractor onboarding stays explicitly flag-gated (Day-1 decision, not a bug)', () => {
  assert.match(setup, /app\.get\('\/onboarding\/contractor', \{ preHandler: ownerOnly \}/,
    'the route exists and is owner-gated');
  assert.match(setup, /if \(!config\.contractorOnboarding\) return reply\.code\(404\)/,
    'handlers 404 while the flag is off — the crawl 404 is the flag, not a dead route');
});
