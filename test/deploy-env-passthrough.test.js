// deploy.py env contract (no DB, no network): env_vars() must carry the owner-switched keys from
// secrets.env into the deployed env — CRM_TWILIO_ENABLED and CRM_SEND_ENABLED (Marcos turned texting
// ON for RankHub, 2026-11-29; the 2026-11-30 deploy had to top them up by hand because deploy.py did
// not carry them, and a full deploy would have dropped them again) and FIRECRAWL_API_KEY (the link
// verifier's fallback key, src/backlinks/firecrawl.js). Values come from secrets.env only: an absent
// key stays absent (never defaulted on) and is only reported in the missing list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DRIVER = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('deploy', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
sec = json.loads(sys.argv[2])
env, missing, _ = m.env_vars(sec, 'mysql://test')
keys = ['CRM_TWILIO_ENABLED', 'CRM_SEND_ENABLED', 'FIRECRAWL_API_KEY', 'UI_APP_LIBRARY_PREVIEW', 'UI_APP_LIBRARY', 'SEO_FIELD_2029', 'ROS_GUARDED_SHELL', 'FEATURE_TOGGLE_PANEL', 'FOUNDING_PRESALE', 'BRAIN_VAULT_SYNC']
optional = ['CRM_THREAD_CARD_PEEK', 'CRM_THREAD_CARD_ACTIONS', 'CRM_CALL_RECORDING_PLAYER']
print(json.dumps({'env': {k: env.get(k) for k in keys + optional}, 'missing': [k for k in keys if k in missing]}))
`;
function envVars(sec) {
  const out = execFileSync('python3', ['-c', DRIVER, path.join(root, 'scripts', 'deploy.py'), JSON.stringify(sec)], { encoding: 'utf8' });
  return JSON.parse(out.trim().split('\n').pop());
}
// Supplying the generated-once secrets keeps env_vars() away from append_secret (no file writes).
const BASE = { RANKHUB_SESSION_SECRET: 's', RANKHUB_CONNECTOR_ENCRYPTION_KEY: 'e', RANKHUB_JOBS_KEY: 'j', RANKHUB_OWNER_PASSWORD: 'p' };

test('deploy env: configured switches, Firecrawl key and the private App View preview ride from secrets.env', () => {
  const r = envVars({ ...BASE, CRM_TWILIO_ENABLED: '1', CRM_SEND_ENABLED: '1', FIRECRAWL_API_KEY: 'fc-test-value', RANKHUB_UI_APP_LIBRARY_PREVIEW: '17:29' });
  assert.equal(r.env.CRM_TWILIO_ENABLED, '1');
  assert.equal(r.env.CRM_SEND_ENABLED, '1');
  assert.equal(r.env.FIRECRAWL_API_KEY, 'fc-test-value');
  assert.equal(r.env.UI_APP_LIBRARY_PREVIEW, '17:29');
  // UI_APP_LIBRARY is a FEATURES_ON switch since the owner widen (2026-12-05): it deploys '1' by design.
  assert.equal(r.env.UI_APP_LIBRARY, '1');
  // SEO_FIELD_2029 is a FEATURES_ON switch since owner approval (2026-12-27): it deploys '1' by design.
  assert.equal(r.env.SEO_FIELD_2029, '1');
  assert.deepEqual(r.missing, []);
});

test('deploy env: absent keys stay absent (never defaulted on) and are only reported missing', () => {
  const r = envVars({ ...BASE });
  assert.equal(r.env.CRM_TWILIO_ENABLED, null, 'send switch must not default on');
  assert.equal(r.env.CRM_SEND_ENABLED, null, 'send switch must not default on');
  assert.equal(r.env.FIRECRAWL_API_KEY, null);
  assert.equal(r.env.UI_APP_LIBRARY_PREVIEW, null);
  // FEATURES_ON switches are not secrets.env keys: the widen keeps UI_APP_LIBRARY '1' even with an empty secrets.env.
  assert.equal(r.env.UI_APP_LIBRARY, '1');
  assert.equal(r.env.SEO_FIELD_2029, '1');
  assert.equal(envVars({ ...BASE, RANKHUB_SEO_FIELD_2029: '0' }).env.SEO_FIELD_2029, '0');
  assert.ok(r.missing.includes('FIRECRAWL_API_KEY'), 'absent Firecrawl key is reported, not fatal');
});

for (const key of ['ROS_GUARDED_SHELL', 'FEATURE_TOGGLE_PANEL', 'FOUNDING_PRESALE', 'BRAIN_VAULT_SYNC']) test('deploy env: explicit activation for ' + key, () => {
  const unset = envVars(BASE);
  assert.equal(unset.env[key], null);
  assert.ok(!unset.missing.includes(key), key + ' is opt-in, not in missing passthrough list');
  assert.equal(envVars({ ...BASE, [key]: '' }).env[key], null);
  assert.equal(envVars({ ...BASE, [key]: '0' }).env[key], null);
  assert.equal(envVars({ ...BASE, [key]: '1' }).env[key], '1');
  assert.equal(envVars({ ...BASE, [key]: '1', ['RANKHUB_' + key]: '0' }).env[key], null);
  assert.equal(envVars({ ...BASE, ['RANKHUB_' + key]: '1' }).env[key], '1');
});

test('the three optional conversation switches never enable themselves on deploy', () => {
  const keys = ['CRM_THREAD_CARD_PEEK', 'CRM_THREAD_CARD_ACTIONS', 'CRM_CALL_RECORDING_PLAYER'];
  const defaults = envVars(BASE).env;
  for (const key of keys) assert.equal(defaults[key], null);
  for (const value of ['0','1']) {
    const explicit = envVars({...BASE,...Object.fromEntries(keys.map(key=>[key,value]))}).env;
    for (const key of keys) assert.equal(explicit[key],value);
  }
});
