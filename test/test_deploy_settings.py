"""Deploy env packing (D-435) and the src/config.js RANKHUB_SETTINGS round trip.

Hostinger's Node env PUT fails near 50 keys or a 4 KB value. scripts/deploy.py keeps boot
keys top-level and packs every other deployed key into RANKHUB_SETTINGS. src/config.js
(there is no src/rankhub/config.py) unpacks that JSON at import. These tests use fake
values only and never read secrets.env.
"""
import importlib.util
import json
import os
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
QUARANTINE = (
    'GHL_LOCATION_ID_WSG', 'GHL_PIT_WSG', 'WP_APPPASS_STEAKSUMMIT',
    'ALPACA_API_KEY', 'ALPACA_SECRET', 'GMGN_TOKEN', 'GMGN_API_KEY',
)


def _load_deploy():
    spec = importlib.util.spec_from_file_location('deploy', ROOT / 'scripts' / 'deploy.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


deploy = _load_deploy()


def _node(code, env):
    child = os.environ.copy()
    for key in list(child):
        if key == 'RANKHUB_SETTINGS' or key.startswith('RANKHUB_SETTINGS_') or key.startswith('LUX_'):
            del child[key]
    child.update(env)
    result = subprocess.run(
        ['node', '--input-type=module', '-e', code],
        cwd=ROOT, env=child, capture_output=True, text=True, check=False,
    )
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout.strip().splitlines()[-1])


def test_boot_keys_stay_top_level_and_lux_is_packed():
    secret = 'lux-key-fake'
    packed = deploy.pack_env({
        'NODE_ENV': 'production',
        'PORT': '3000',
        'DATABASE_URL': 'mysql://user:pass@127.0.0.1:3306/rankhub',
        'SESSION_SECRET': 'session-fake',
        'APP_COMMIT': 'abc1234def',
        'APP_DEPLOYED_AT': '2026-11-06T00:00:00Z',
        'LUX_API_KEY': secret,
        'LUX_API_URL': 'https://photos.example.test',
        'GHL_PIT': 'pit-fake',
        'SIGNUP_ENABLED': '0',
    })
    assert set(packed) == {
        'NODE_ENV', 'PORT', 'DATABASE_URL', 'SESSION_SECRET', 'APP_COMMIT', 'APP_DEPLOYED_AT', 'RANKHUB_SETTINGS',
    }
    blob = json.loads(packed['RANKHUB_SETTINGS'])
    assert blob['LUX_API_KEY'] == secret
    assert blob['LUX_API_URL'] == 'https://photos.example.test'
    assert blob['GHL_PIT'] == 'pit-fake'
    assert 'SESSION_SECRET' not in blob
    assert 'DATABASE_URL' not in blob


def test_quarantine_never_ships():
    dirty = {name: f'value-for-{name}' for name in QUARANTINE}
    dirty.update({'NODE_ENV': 'production', 'LUX_API_URL': 'https://photos.example.test', 'GHL_PIT': 'pit-fake'})
    packed = deploy.pack_env(dirty)
    rendered = json.dumps(packed)
    for name in QUARANTINE:
        assert name not in packed
        assert name not in rendered
        assert f'value-for-{name}' not in rendered
    assert json.loads(packed['RANKHUB_SETTINGS'])['LUX_API_URL'] == 'https://photos.example.test'


def test_passthrough_list_wires_lux_and_skips_quarantine():
    assert 'LUX_API_KEY' in deploy.passthrough
    assert 'LUX_API_URL' in deploy.passthrough
    assert 'LUX_ADMIN_TOKEN' in deploy.passthrough
    assert 'YOUTUBE_API_KEY' in deploy.passthrough
    assert 'AI_INPUT_USD_PER_MILLION' not in deploy.passthrough
    assert 'AI_OUTPUT_USD_PER_MILLION' not in deploy.passthrough
    for name in deploy.passthrough:
        assert deploy.quarantined(name) is False
    assert 'GHL_PIT_STEVE' in deploy.passthrough
    for name in ('GHL_LOCATION_ID_WSG', 'GHL_PIT_WSG', 'WP_APPPASS_STEAKSUMMIT'):
        assert name not in deploy.passthrough


def test_env_vars_does_not_copy_quarantine_and_packs_under_the_ceiling(monkeypatch):
    monkeypatch.setattr(deploy, 'append_secret', lambda *args, **kwargs: None)
    sec = {
        'RANKHUB_SESSION_SECRET': 'session-fake',
        'RANKHUB_CONNECTOR_ENCRYPTION_KEY': 'enc-fake',
        'RANKHUB_JOBS_KEY': 'jobs-fake',
        'RANKHUB_OWNER_PASSWORD': 'owner-fake',
        'GHL_PIT_WSG': 'wsg-fake',
        'GHL_LOCATION_ID_WSG': 'wsg-loc-fake',
        'WP_APPPASS_STEAKSUMMIT': 'steak-fake',
        'ALPACA_API_KEY': 'alpaca-fake',
        'GMGN_TOKEN': 'gmgn-fake',
    }
    for name in deploy.passthrough:
        sec[name] = f'v-{name}'
    env, missing, _jobs = deploy.env_vars(sec, 'mysql://user:pass@127.0.0.1:3306/rankhub')
    assert missing == []
    for name in QUARANTINE:
        assert name not in env
    packed = deploy.pack_env(dict(env, APP_COMMIT='abc1234', APP_DEPLOYED_AT='2026-11-06T00:00:00Z'))
    assert len(packed) < deploy.ENV_MAX_VARS
    assert all(len(value) < deploy.ENV_MAX_BYTES for value in packed.values())
    blob = _node(
        "import { unpackSettings } from './src/config.js';"
        "const env = JSON.parse(process.env.ROUNDTRIP_ENV);"
        "unpackSettings(env, () => {});"
        "process.stdout.write(JSON.stringify(env));",
        {'ROUNDTRIP_ENV': json.dumps(packed)},
    )
    assert blob['GHL_PIT_STEVE'] == 'v-GHL_PIT_STEVE'
    assert blob['LUX_API_KEY'] == 'v-LUX_API_KEY'
    assert blob['LUX_API_URL'] == 'v-LUX_API_URL'
    assert blob['LUX_ADMIN_TOKEN'] == 'v-LUX_ADMIN_TOKEN'
    assert blob['SEO_FIELD_2029'] == '1'
    rendered = json.dumps(packed)
    for name in QUARANTINE:
        assert name not in rendered


def test_chunks_stay_under_max_chars_and_b64_round_trips():
    packed = deploy.pack_env({k: 'v' * 90 for k in sorted(deploy.PACKABLE)}, max_chars=300)
    chunks = {k: v for k, v in packed.items() if k.startswith('RANKHUB_SETTINGS')}
    assert 'RANKHUB_SETTINGS_2' in chunks
    assert all(len(v) <= 300 for v in chunks.values())
    decoded = _node(
        "import { unpackSettings } from './src/config.js';"
        "const env = JSON.parse(process.env.ROUNDTRIP_ENV);"
        "const warnings = []; unpackSettings(env, (m) => warnings.push(m));"
        "const out = {};"
        "for (const [k, v] of Object.entries(env)) if (!k.startsWith('RANKHUB_SETTINGS')) out[k] = v;"
        "process.stdout.write(JSON.stringify({ out, warnings }));",
        {'ROUNDTRIP_ENV': json.dumps(chunks)},
    )
    assert decoded['warnings'] == []
    for key in deploy.PACKABLE:
        assert decoded['out'][key] == 'v' * 90


def test_config_js_round_trip_decodes_lux_and_keeps_boot_env(monkeypatch):
    secret = 'lux-key-fake'
    packed = deploy.pack_env({
        'NODE_ENV': 'production',
        'DATABASE_URL': 'mysql://user:pass@127.0.0.1:3306/rankhub',
        'SESSION_SECRET': 'session-fake',
        'APP_COMMIT': 'abc1234',
        'LUX_API_KEY': secret,
        'LUX_API_URL': 'https://photos.example.test/',
        'GHL_PIT': 'pit-"quoted"',
        'GHL_PIT_WSG': 'wsg-fake',
        'ALPACA_API_KEY': 'alpaca-fake',
        'GMGN_TOKEN': 'gmgn-fake',
        'WP_APPPASS_STEAKSUMMIT': 'steak-fake',
    })
    decoded = _node(
        "import { unpackSettings } from './src/config.js';"
        "const env = JSON.parse(process.env.ROUNDTRIP_ENV);"
        "unpackSettings(env, () => {});"
        "process.stdout.write(JSON.stringify(env));",
        {'ROUNDTRIP_ENV': json.dumps(packed)},
    )
    assert decoded['LUX_API_KEY'] == secret
    assert decoded['LUX_API_URL'] == 'https://photos.example.test/'
    assert decoded['GHL_PIT'] == 'pit-"quoted"'
    assert decoded['SESSION_SECRET'] == 'session-fake'
    assert decoded['DATABASE_URL'] == 'mysql://user:pass@127.0.0.1:3306/rankhub'
    assert 'GHL_PIT_WSG' not in decoded
    assert 'ALPACA_API_KEY' not in decoded
    assert 'GMGN_TOKEN' not in decoded
    assert 'WP_APPPASS_STEAKSUMMIT' not in decoded

    lux = _node(
        "const { config } = await import('./src/config.js');"
        "process.stdout.write(JSON.stringify({ url: config.lux.apiUrl, token: config.lux.adminToken }));",
        {'RANKHUB_SETTINGS': packed['RANKHUB_SETTINGS'], 'NODE_ENV': 'production'},
    )
    assert lux == {'url': 'https://photos.example.test', 'token': secret}

    preferred = _node(
        "const { config } = await import('./src/config.js');"
        "process.stdout.write(JSON.stringify({ token: config.lux.adminToken }));",
        {'LUX_ADMIN_TOKEN': 'admin-token-fake', 'LUX_API_KEY': secret},
    )
    assert preferred == {'token': 'admin-token-fake'}


def test_prepare_env_log_has_no_secret(monkeypatch):
    lines = []
    monkeypatch.setattr(deploy, 'log', lambda message: lines.append(message))
    secret = 'SUPERSECRETVALUE'
    packed = deploy.prepare_env({
        'NODE_ENV': 'production',
        'SESSION_SECRET': secret,
        'LUX_API_KEY': secret,
        'GHL_PIT_WSG': secret,
    })
    assert secret not in '\n'.join(lines)
    blob = json.loads(packed['RANKHUB_SETTINGS'])
    assert blob == {'LUX_API_KEY': secret}
    assert packed['SESSION_SECRET'] == secret
    assert 'GHL_PIT_WSG' not in packed


def test_env_budget_warning_omits_values():
    _count, _nbytes, warnings = deploy.env_budget({'K': 'TOPSECRETVALUE' * 1000})
    assert warnings
    assert any('bytes is at or over' in warning for warning in warnings)
    assert all('TOPSECRETVALUE' not in warning for warning in warnings)


def test_pack_env_is_idempotent():
    once = deploy.pack_env({'NODE_ENV': 'production', 'LUX_API_URL': 'https://photos.example.test', 'FILE_MAX_MB': '25'})
    twice = deploy.pack_env(once)
    assert twice == once
