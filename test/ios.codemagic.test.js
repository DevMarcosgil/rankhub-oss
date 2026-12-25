// test/ios.codemagic.test.js — the build workflow has every step the spec lists, triggers only on ios-v* tags, carries no
// secret, and the runbook names each Marcos item. Drafts for Marcos are marked as drafts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const y = read('codemagic.yaml');

// One workflow's text, from its top-level key up to the next workflow. The unsigned ios-review
// workflow also runs `npm ci`, so an order check on the whole file no longer describes TestFlight.
function workflowBlock(name) {
  const re = new RegExp(`^  ${name}:$`, 'm');
  const m = re.exec(y);
  assert.ok(m, `${name} workflow is missing`);
  const rest = y.slice(m.index + m[0].length);
  const next = rest.search(/^  [A-Za-z0-9_-]+:$/m);
  return y.slice(m.index, next < 0 ? undefined : m.index + m[0].length + next);
}
function stepsInOrder(block, order, where) {
  let at = -1;
  for (const s of order) { const i = block.indexOf(s); assert.ok(i > at, `${s} missing or out of order in ${where}`); at = i; }
}

test('workflow steps in order, tag trigger, TestFlight', () => {
  const tf = workflowBlock('ios-testflight');
  stepsInOrder(tf, ['pattern: \'ios-v*\'', 'npm ci', 'node scripts/mobile-shell.mjs', 'npx cap sync ios', 'xcode-project use-profiles', 'agvtool new-version', 'xcode-project build-ipa', 'submit_to_testflight: true'], 'ios-testflight');
  assert.match(tf, /bundle_identifier: pro\.centraltree\.rankhub/);
  assert.match(tf, /distribution_type: app_store/);
  assert.match(read('mobile/ios/App/App.xcodeproj/project.pbxproj'), /VERSIONING_SYSTEM = "apple-generic";/, 'agvtool needs apple-generic versioning');
});

test('ios-review compiles the simulator app unsigned, with no tag, signing or TestFlight upload', () => {
  const rev = workflowBlock('ios-review');
  stepsInOrder(rev, ['npm ci', 'node scripts/mobile-shell.mjs', 'npx cap sync ios', 'CODE_SIGNING_ALLOWED=NO'], 'ios-review');
  assert.match(rev, /CODE_SIGNING_REQUIRED=NO/);
  assert.doesNotMatch(rev, /^ {4}triggering:/m);
  assert.doesNotMatch(rev, /pattern:\s*'ios-v\*'/);
  assert.doesNotMatch(rev, /^ {4}integrations:/m);
  assert.doesNotMatch(rev, /^ {6}groups:/m);
  assert.doesNotMatch(rev, /^ {4}publishing:/m);
  assert.doesNotMatch(rev, /submit_to_testflight/);
  assert.doesNotMatch(rev, /xcode-project use-profiles/);
});

test('internal TestFlight is manual, signs for internal testing and uploads without beta review', () => {
  const tf = workflowBlock('ios-testflight');
  const internal = workflowBlock('ios-testflight-internal');
  assert.match(tf, /^    environment: &ios_signed_environment$/m);
  assert.match(internal, /^    environment: \*ios_signed_environment$/m);
  for (const step of ['install', 'shell', 'sync', 'ipa']) {
    assert.match(tf, new RegExp(`^      - &ios_${step}$`, 'm'));
  }
  stepsInOrder(internal, [
    '*ios_install', '*ios_shell', '*ios_sync', 'xcode-project use-profiles',
    '--custom-export-options=\'{"testFlightInternalTestingOnly": true}\'',
    'get-latest-build-number', 'PROJECT_BUILD_NUMBER', 'agvtool new-version', '*ios_ipa', 'auth: integration',
  ], 'ios-testflight-internal');
  assert.doesNotMatch(internal, /^ {4}(triggering|scheduling):/m);
  assert.match(internal.trimEnd(), /\r?\n {4}publishing:\r?\n {6}app_store_connect:\r?\n {8}auth: integration$/);
});

test('publish step can resolve Vertical Agent, and the build number stays above 4', () => {
  // App Store Connect Apple ID (App Information), not an Apple ID email and not a secret.
  // The publisher passes it to altool, which otherwise fails with
  // "Cannot determine the Apple ID from Bundle ID".
  assert.match(y, /APP_STORE_APPLE_ID:\s*"6824515438"/);
  assert.match(y, /APP_STORE_CONNECT_ALTOOL_ADDITIONAL_ARGUMENTS:\s*"--apple-id 6824515438"/);
  assert.match(y, /FLOOR=5/, 'builds 2 and 4 are already used');
  const pbx = read('mobile/ios/App/App.xcodeproj/project.pbxproj');
  assert.equal((pbx.match(/CURRENT_PROJECT_VERSION = 5;/g) || []).length, 2);
});

test('no secret in the repo', () => {
  assert.ok(!/BEGIN (EC )?PRIVATE KEY/.test(y));
  assert.ok(!/\b[A-Z0-9]{10}\b\.p8/.test(y));
  assert.ok(!/issuer_id:\s*[0-9a-f-]{36}/i.test(y));
  for (const f of ['docs/mobile/SETUP.md', 'docs/mobile/REVIEW-NOTES.md', 'docs/mobile/PRIVACY-DRAFT.md', 'docs/mobile/SUPPORT-DRAFT.md']) assert.ok(!/BEGIN (EC )?PRIVATE KEY/.test(read(f)), f);
});

test('runbook covers M1-M7 and the review notes cover 4.2, 5.1.1 and 3.1.1', () => {
  const setup = read('docs/mobile/SETUP.md');
  for (const m of ['M1', 'M2', 'M3', 'M4', 'M5', 'M6', 'M7']) assert.match(setup, new RegExp(`## ${m}\\b`));
  const notes = read('docs/mobile/REVIEW-NOTES.md');
  for (const g of ['4.2', '5.1.1', '3.1.1']) assert.ok(notes.includes(g), g);
});

test('privacy and support texts are drafts, not published, and invent no contact address', () => {
  for (const f of ['docs/mobile/PRIVACY-DRAFT.md', 'docs/mobile/SUPPORT-DRAFT.md']) {
    const t = read(f);
    assert.match(t.split('\n').slice(0, 4).join('\n'), /DRAFT/, f);
    assert.match(t, /\[Marcos chooses the address, M6\]/, f);
    assert.ok(!/[A-Za-z0-9._-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/.test(t), `${f} has an email address`);
  }
  assert.ok(!fs.existsSync(path.join(root, 'views/public/privacy.ejs')) && !fs.existsSync(path.join(root, 'views/public/support.ejs')), 'no public page is published by this lane');
});
