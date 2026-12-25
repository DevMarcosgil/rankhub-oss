// Packed settings (D-435): src/config.js unpacks RANKHUB_SETTINGS[_N] into process.env (real env wins), and
// scripts/deploy.py pack_env keeps boot keys top-level and packs every other deployed key so Hostinger's
// env PUT stays under its 50-key / 4 KB ceiling. No database needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { unpackSettings } from '../src/config.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function run(env) {
  const warnings = [];
  const applied = unpackSettings(env, (m) => warnings.push(m));
  return { env, applied, warnings };
}

test('packed only: every key fills the env as a string', () => {
  const { env, applied, warnings } = run({ RANKHUB_SETTINGS: JSON.stringify({ SIGNUP_ENABLED: '0', FILE_MAX_MB: 40, TRUST_PROXY: '1' }) });
  assert.equal(env.SIGNUP_ENABLED, '0');
  assert.equal(env.FILE_MAX_MB, '40');
  assert.equal(env.TRUST_PROXY, '1');
  assert.deepEqual(applied.sort(), ['FILE_MAX_MB', 'SIGNUP_ENABLED', 'TRUST_PROXY']);
  assert.deepEqual(warnings, []);
});

test('individual only: nothing packed, env untouched, no warning', () => {
  const { env, applied, warnings } = run({ SIGNUP_ENABLED: '1', FILE_MAX_MB: '25' });
  assert.deepEqual(env, { SIGNUP_ENABLED: '1', FILE_MAX_MB: '25' });
  assert.deepEqual(applied, []);
  assert.deepEqual(warnings, []);
});

test('both: an individual env var wins over the packed value', () => {
  const { env, applied } = run({ SIGNUP_ENABLED: '1', RANKHUB_SETTINGS: JSON.stringify({ SIGNUP_ENABLED: '0', GEOCODE_ENABLED: '1' }) });
  assert.equal(env.SIGNUP_ENABLED, '1');
  assert.equal(env.GEOCODE_ENABLED, '1');
  assert.deepEqual(applied, ['GEOCODE_ENABLED']);
});

test('malformed JSON is ignored with a warning that carries no value', () => {
  const secretish = 'SHOULD_NOT_APPEAR_123';
  const { env, applied, warnings } = run({ RANKHUB_SETTINGS: `{"SIGNUP_ENABLED":"0",${secretish}` });
  assert.equal(env.SIGNUP_ENABLED, undefined);
  assert.deepEqual(applied, []);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /RANKHUB_SETTINGS is not a valid JSON object; ignored/);
  assert.ok(!warnings[0].includes(secretish));
});

test('non-object JSON (array, string) is ignored with a warning', () => {
  assert.equal(run({ RANKHUB_SETTINGS: '[1,2]' }).warnings.length, 1);
  assert.equal(run({ RANKHUB_SETTINGS: '"x"' }).warnings.length, 1);
});

test('empty value is a no-op without a warning', () => {
  assert.deepEqual(run({ RANKHUB_SETTINGS: '' }).warnings, []);
});

test('spill chunks _2.. are read, b64 form decodes, bad keys and nested values are skipped', () => {
  const b64 = 'b64:' + Buffer.from(JSON.stringify({ SMTP_PORT: 465 })).toString('base64');
  const { env, warnings } = run({
    RANKHUB_SETTINGS: JSON.stringify({ APP_URL: 'https://x.test', 'bad-key': '1', NESTED: { a: 1 }, NUL: null, RANKHUB_SETTINGS_9: '{}' }),
    RANKHUB_SETTINGS_2: b64,
    RANKHUB_SETTINGS_3: 'not json',
  });
  assert.equal(env.APP_URL, 'https://x.test');
  assert.equal(env.SMTP_PORT, '465');
  assert.equal(env['bad-key'], undefined);
  assert.equal(env.NESTED, undefined);
  assert.equal(env.NUL, undefined);
  assert.equal(env.RANKHUB_SETTINGS_9, undefined);
  assert.deepEqual(warnings, ['RANKHUB_SETTINGS_3 is not a valid JSON object; ignored']);
});

test('config.js applies RANKHUB_SETTINGS at import (fresh process), env still wins', () => {
  const code = "const { config, buildInfo } = await import('./src/config.js');"
    + "console.log(JSON.stringify({ s: config.signupEnabled, mb: config.files.maxMb, smtp: config.smtp.port, tp: config.trustProxy, c: buildInfo().commit, ai: process.env.AI_INPUT_USD_PER_MILLION }));";
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(RANKHUB_SETTINGS|SIGNUP_ENABLED|FILE_MAX_MB|SMTP_PORT|TRUST_PROXY|APP_COMMIT|AI_INPUT_USD_PER_MILLION)/.test(k)) delete env[k];
  env.RANKHUB_SETTINGS = JSON.stringify({ SIGNUP_ENABLED: '0', FILE_MAX_MB: '40', SMTP_PORT: '465', TRUST_PROXY: '1', APP_COMMIT: '0a6f23c9d1e2', AI_INPUT_USD_PER_MILLION: '3' });
  env.SMTP_PORT = '2525';
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: ROOT, env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split(/\r?\n/).pop());
  assert.deepEqual(out, { s: false, mb: 40, smtp: 2525, tp: 1, c: '0a6f23c', ai: '3' });
});

// ---- deploy side (Python). Runs when a python 3 is on PATH; otherwise skipped with a reason. ----
function findPython() {
  for (const cmd of ['python3', 'python']) {
    const r = spawnSync(cmd, ['-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8' });
    if (r.status === 0 && r.stdout.trim() === '3') return cmd;
  }
  return null;
}
const PY = findPython();

function py(body) {
  const script = [
    'import sys, json, importlib.util',
    `spec = importlib.util.spec_from_file_location('deploy', ${JSON.stringify(path.join(ROOT, 'scripts', 'deploy.py'))})`,
    'd = importlib.util.module_from_spec(spec); spec.loader.exec_module(d)',
    body,
  ].join('\n');
  const r = spawnSync(PY, ['-c', script], { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split(/\r?\n/).pop());
}

test('deploy pack_env: boot keys stay top-level, other keys pack, quarantine is dropped', () => {
  const out = py(`
env = {'NODE_ENV': 'production', 'PORT': '3000', 'DATABASE_URL': 'mysql://u:p@h/db', 'SESSION_SECRET': 's3',
       'APP_COMMIT': 'abc', 'APP_DEPLOYED_AT': '2026-11-06T00:00:00Z', 'GHL_PIT': 'p', 'SMTP_PASS': 'x',
       'SIGNUP_ENABLED': '0', 'TRUST_PROXY': '1', 'GHL_LOCATION_ID': 'loc', 'FILE_MAX_MB': '25',
       'UNCLASSIFIED_NEW': 'v', 'LUX_API_KEY': 'lux-secret', 'LUX_API_URL': 'https://photos.example.test',
       'GHL_PIT_WSG': 'wsg-secret', 'GHL_LOCATION_ID_WSG': 'wsg-loc', 'GHL_PIT_STEVE': 'steve-secret',
       'WP_APPPASS_STEAKSUMMIT': 'steak-secret', 'ALPACA_API_KEY': 'alpaca-secret', 'GMGN_TOKEN': 'gmgn-secret'}
final = d.pack_env(env)
print(json.dumps({'keys': sorted(final), 'settings': json.loads(final['RANKHUB_SETTINGS'])}))`);
  assert.deepEqual(out.keys, ['APP_COMMIT', 'APP_DEPLOYED_AT', 'DATABASE_URL', 'NODE_ENV', 'PORT', 'RANKHUB_SETTINGS', 'SESSION_SECRET']);
  assert.deepEqual(out.settings, {
    FILE_MAX_MB: '25', GHL_LOCATION_ID: 'loc', GHL_PIT: 'p', GHL_PIT_STEVE: 'steve-secret', LUX_API_KEY: 'lux-secret',
    LUX_API_URL: 'https://photos.example.test', SIGNUP_ENABLED: '0', SMTP_PASS: 'x', TRUST_PROXY: '1', UNCLASSIFIED_NEW: 'v',
  });
  const packed = JSON.stringify(out.settings);
  for (const banned of ['wsg-secret', 'wsg-loc', 'steak-secret', 'alpaca-secret', 'gmgn-secret']) {
    assert.equal(packed.includes(banned), false, banned);
  }
});

test('deploy pack_env: no packable settings means no RANKHUB_SETTINGS var', () => {
  const out = py(`print(json.dumps(sorted(d.pack_env({'SESSION_SECRET': 's'}))))`);
  assert.deepEqual(out, ['SESSION_SECRET']);
});

test('deploy pack_env: long settings spill into _2 chunks, each a complete object under the cap; b64 decodes in config.js', () => {
  const out = py(`
env = {k: 'v' * 90 for k in sorted(d.PACKABLE)}
final = d.pack_env(env, max_chars=300)
b = d.pack_env({'SIGNUP_ENABLED': '0'}, b64=True)
chunks = {k: v for k, v in final.items() if k.startswith('RANKHUB_SETTINGS')}
print(json.dumps({'chunks': chunks, 'lens': [len(v) for v in chunks.values()], 'b64': b['RANKHUB_SETTINGS']}))`);
  const names = Object.keys(out.chunks);
  assert.ok(names.length > 1);
  assert.ok(names.includes('RANKHUB_SETTINGS_2'));
  assert.ok(out.lens.every((n) => n <= 300));
  const { env, warnings } = run({ ...out.chunks });
  assert.deepEqual(warnings, []);
  const packable = py(`print(json.dumps(sorted(d.PACKABLE)))`);
  for (const k of packable) assert.equal(env[k], 'v'.repeat(90), k);
  assert.ok(out.b64.startsWith('b64:'));
  assert.equal(run({ RANKHUB_SETTINGS: out.b64 }).env.SIGNUP_ENABLED, '0');
});

test('deploy env_budget: counts vars and bytes, warns near the limit, never prints a value', () => {
  const out = py(`
small = d.env_budget({'A': 'xy', 'BB': 'z'})
many = d.env_budget({f'K{i}': 'TOPSECRETVALUE' for i in range(d.ENV_WARN_VARS)})
big = d.env_budget({'K': 'TOPSECRETVALUE' * 1000})
logged = []
d.log = lambda m: logged.append(m)
d.prepare_env({'NODE_ENV': 'production', 'LUX_API_KEY': 'TOPSECRETVALUE', 'SESSION_SECRET': 'TOPSECRETVALUE'})
print(json.dumps({'small': small, 'many': many, 'big': big, 'logged': logged}))`);
  assert.deepEqual(out.small, [2, 6, []]);
  assert.equal(out.many[2].length, 1);
  assert.match(out.many[2][0], /env vars is at or over/);
  assert.ok(out.big[2].length >= 1);
  assert.match(out.big[2][0], /bytes is at or over/);
  const text = JSON.stringify(out);
  assert.equal(text.includes('TOPSECRETVALUE'), false);
});

test('deploy: the real env_vars() set lands well under the 50-key ceiling once packed', () => {
  const out = py(`
d.append_secret = lambda *a, **k: None
sec = {k: 'v' for k in ['RANKHUB_SESSION_SECRET', 'RANKHUB_CONNECTOR_ENCRYPTION_KEY', 'RANKHUB_JOBS_KEY', 'RANKHUB_OWNER_PASSWORD']}
sec.update({'GHL_PIT_WSG': 'wsg', 'GHL_LOCATION_ID_WSG': 'wsg-loc',
            'WP_APPPASS_STEAKSUMMIT': 'steak', 'ALPACA_API_KEY': 'alpaca', 'GMGN_TOKEN': 'gmgn'})
import re
src = open(d.__file__, encoding='utf-8').read()
m = re.search(r"passthrough = \\[(.*?)\\]\\n", src, re.S)
for k in re.findall(r"'([A-Z0-9_]+)'", m.group(1)):
    sec[k] = 'v'
env, missing, _ = d.env_vars(sec, 'mysql://u:p@h:3306/db')
env['APP_COMMIT'] = 'abc'; env['APP_DEPLOYED_AT'] = '2026-10-05T00:00:00Z'
final = d.pack_env(env)
blob = json.loads(final['RANKHUB_SETTINGS'])
banned = ['GHL_PIT_WSG', 'GHL_LOCATION_ID_WSG', 'WP_APPPASS_STEAKSUMMIT', 'ALPACA_API_KEY', 'GMGN_TOKEN']
print(json.dumps({'before': len(env), 'after': len(final), 'missing': missing,
                  'boot': sorted(k for k in final if not k.startswith('RANKHUB_SETTINGS')),
                  'lux': blob.get('LUX_API_KEY'), 'url': blob.get('LUX_API_URL'),
                  'bannedInEnv': [k for k in banned if k in env or k in final or k in blob],
                  'maxValue': max(len(v) for v in final.values())}))`);
  assert.deepEqual(out.missing, []);
  assert.ok(out.before >= 45, `before ${out.before}`);
  assert.ok(out.after < 30, `after ${out.after}`);
  assert.ok(out.after < 50, `after ${out.after}`);
  assert.deepEqual(out.boot, ['APP_COMMIT', 'APP_DEPLOYED_AT', 'DATABASE_URL', 'NODE_ENV', 'SESSION_SECRET']);
  assert.equal(out.lux, 'v');
  assert.equal(out.url, 'v');
  assert.deepEqual(out.bannedInEnv, []);
  assert.ok(out.maxValue < 4096, `max value ${out.maxValue}`);
});

test('config.js reads LUX_API_KEY from RANKHUB_SETTINGS when LUX_ADMIN_TOKEN is unset', () => {
  const code = "const { config } = await import('./src/config.js');"
    + "console.log(JSON.stringify({ url: config.lux.apiUrl, token: config.lux.adminToken }));";
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(RANKHUB_SETTINGS|LUX_)/.test(k)) delete env[k];
  env.RANKHUB_SETTINGS = JSON.stringify({ LUX_API_URL: 'https://photos.example.test/', LUX_API_KEY: 'lux-from-blob' });
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: ROOT, env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split(/\r?\n/).pop());
  assert.deepEqual(out, { url: 'https://photos.example.test', token: 'lux-from-blob' });
});
