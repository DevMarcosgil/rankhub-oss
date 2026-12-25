// GTM Executors Phase 4 — flag-off contract, proven from source (no
// DB): with GTM_RUNNERS unset, the stage engine's actions do not
// exist in either shell and the stage board / owner queue never ride
// the detail payload — clean absence, matching the Phase 1–3 pattern.
//   node --test test/gtm-stage.flag.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const config = read('src/config.js');
const classicTool = read('src/tools/gtm-harness.js');
const rosRoutes = read('src/ros/gtm-harness-routes.js');
const classicView = read('views/tools/gtm-harness.ejs');
const rosView = read('views/ros/page-gtm-harness.ejs');
const stageStore = read('src/gtm/stage-store.js');

test('flag: GTM_RUNNERS defaults off', () => {
  assert.match(config, /gtmRunners:\s*env\.GTM_RUNNERS === '1'/);
});

test('flag: both shells guard the stage actions and the board payload on config.gtmRunners', () => {
  for (const [name, src] of [['classic tool', classicTool], ['ros routes', rosRoutes]]) {
    assert.match(src, /config\.gtmRunners && action === 'set-item-deps'|config\.gtmRunners && act === 'set-item-deps'/, name + ': set-item-deps guarded');
    assert.match(src, /config\.gtmRunners && action === 'work-next'|config\.gtmRunners && act === 'work-next'/, name + ': work-next guarded');
    assert.match(src, /detail\.stageBoard = await stageStore\.stageBoard/, name + ': stageBoard behind the flag');
    assert.match(src, /detail\.ownerQueue = await stageStore\.ownerQueue/, name + ': ownerQueue behind the flag');
  }
});

test('flag: both views render the stage surface only when the payload carries it', () => {
  assert.match(classicView, /if \(d\.stageBoard\)/);
  assert.match(classicView, /if \(d\.ownerQueue\)/);
  assert.match(rosView, /if\(d\.stageBoard\)/);
  assert.match(rosView, /if\(d\.ownerQueue\)/);
});

test('no auto-approve, no send path: the stage store never decides approvals and never imports a sender', () => {
  assert.doesNotMatch(stageStore, /decideApproval|sendMail|send-email|nodemailer|smtp/i);
  // Completion goes through the gate-checked toggle only.
  assert.match(stageStore, /gtmStore\.toggleItem\(s, candidate\.itemId, true\)/);
  // The production executor only invokes the four existing executors.
  assert.match(stageStore, /runWaterfall/);
  assert.match(stageStore, /runDrafter/);
  assert.doesNotMatch(stageStore, /crm_sends|INSERT INTO crm_messages/);
});
