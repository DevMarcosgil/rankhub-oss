import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

// Exercise the same Python readers used on the macOS builder. No signing tools
// are substituted. The unsigned fixture must never produce release evidence.
const fixture = String.raw`
import json, os, plistlib, runpy, stat, subprocess, sys, tempfile, zipfile
from pathlib import Path
script = Path('scripts/mobile-archive-check.py').resolve()
api = runpy.run_path(str(script))
CheckError = api['CheckError']
tmp = tempfile.TemporaryDirectory()
root = Path(tmp.name)
os.chdir(root)
ipa_dir = Path('build/ios/ipa')
ipa_dir.mkdir(parents=True)
ipa = ipa_dir / 'app.ipa'
source = Path('mobile/ios/App/App')
(source / 'public').mkdir(parents=True)
bundle = 'pro.centraltree.rankhub'
team = 'ABCD123456'
version = '0.2.0'
build = '17'
Path('mobile/package.json').write_text(json.dumps({'version':version}))
info = dict(CFBundleIdentifier=bundle, CFBundleShortVersionString=version, CFBundleVersion=build,
            CFBundlePackageType='APPL', WKAppBoundDomains=['verticalagent.app'])
entitlements = {'aps-environment':'production', 'get-task-allow':False,
                'com.apple.developer.associated-domains':['applinks:verticalagent.app'],
                'com.apple.developer.team-identifier':team, 'application-identifier':team + '.' + bundle}
config = {'appId':bundle, 'webDir':'www', 'server':{'allowNavigation':['verticalagent.app']},
          'ios':{'appendUserAgent':'RankHubApp/' + version, 'limitsNavigationsToAppBoundDomains':True}}
privacy = {'NSPrivacyAccessedAPITypes':[
    {'NSPrivacyAccessedAPIType':'NSPrivacyAccessedAPICategoryUserDefaults','NSPrivacyAccessedAPITypeReasons':['CA92.1']},
    {'NSPrivacyAccessedAPIType':'NSPrivacyAccessedAPICategoryFileTimestamp','NSPrivacyAccessedAPITypeReasons':['C617.1']}]}
(source/'PrivacyInfo.xcprivacy').write_bytes(plistlib.dumps(privacy))
(source/'capacitor.config.json').write_text(json.dumps(config))
(source/'public/index.html').write_text('shell')
(source/'public/boot.js').write_text('boot')
def package(extra=()):
    with zipfile.ZipFile(ipa, 'w') as z:
        z.writestr('Payload/App.app/Info.plist',plistlib.dumps(info,fmt=plistlib.FMT_BINARY))
        z.writestr('Payload/App.app/PrivacyInfo.xcprivacy',plistlib.dumps(privacy,fmt=plistlib.FMT_BINARY))
        z.writestr('Payload/App.app/capacitor.config.json', json.dumps(config))
        for path in (source/'public').iterdir():
            z.write(path,'Payload/App.app/public/' + path.name)
        for name in extra:
            z.writestr(name,b'PRIVATE_FIXTURE')
def refused(fn, *args):
    try:
        fn(*args)
    except CheckError as exc:
        assert 'PRIVATE_FIXTURE' not in str(exc)
        return
    raise AssertionError('Verification accepted a rejected fixture')
`;

function check(program) {
  const result = spawnSync('python3', ['-I', '-B', '-c', fixture + '\n' + program], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
}

test('release requires exactly one regular IPA and one top-level application', () => check(`
select = api['select_ipa']
refused(select, ipa_dir)
package()
assert select(ipa_dir) == ipa
second = ipa_dir / 'extra.ipa'
second.write_bytes(ipa.read_bytes())
refused(select, ipa_dir)
second.unlink()
package(['Payload/Other.app/Info.plist'])
refused(api['extract_app'], ipa, root/'multi')
real = ipa.rename(root/'source')
ipa.symlink_to(real)
refused(select, ipa_dir)
`));

test('IPA extraction rejects traversal, duplicate names, aliases and symlinks', () => check(String.raw`
link = zipfile.ZipInfo('Payload/App.app/public/linked')
link.create_system = 3
link.external_attr = (stat.S_IFLNK | 0o777) << 16
for i,name in enumerate(['../PRIVATE_FIXTURE','/absolute','Payload/App.app/../file',
        'Payload/App.app/./public/file',r'Payload\App.app\bad','Payload/App.app/public/INDEX.html',
        'Payload/App.app/public/index.html',link]):
    package([name])
    refused(api['extract_app'],ipa,root/str(i))
assert not (root/'PRIVATE_FIXTURE').exists()
`));

test('only signed distribution entitlement values for this bundle and host qualify', () => check(`
validate = api['check_entitlements']
validate(entitlements,team)
for key,value in [('aps-environment','development'),('get-task-allow',True),
        ('com.apple.developer.associated-domains',['applinks:verticalagent.app','applinks:example.com']),
        ('com.apple.developer.associated-domains',['applinks:ops.example.com']),
        ('application-identifier',team+'.*'),('application-identifier','ZZZZ123456.'+bundle),
        ('com.apple.developer.team-identifier','ZZZZ123456')]:
    refused(validate,{**entitlements,key:value},team)
refused(validate,entitlements,'ZZZZ123456')
refused(validate,{**entitlements,'com.apple.developer.associated-domains':[]},team)
refused(validate,{},team)
`));

test('bundle identity, resolved build, marketing version and app-bound navigation must match', () => check(`
package()
app = api['extract_app'](ipa,root/'extracted')
validate = api['check_bundle']
assert validate(app,source,version,build)['assetCount'] == 2
for key,value in [('CFBundleIdentifier','pro.centraltree.other'),('CFBundleVersion','16'),
        ('CFBundleShortVersionString','$(MARKETING_VERSION)'),('CFBundlePackageType','BNDL'),
        ('WKAppBoundDomains',['example.com']),('WKAppBoundDomains',['ops.example.com']),
        ('NSAppTransportSecurity',{'NSAllowsArbitraryLoads':True})]:
    (app/'Info.plist').write_bytes(plistlib.dumps({**info,key:value}))
    refused(validate,app,source,version,build)
`));

test('release compares actual bundled files, privacy declarations and synced Capacitor settings', () => check(`
package()
app = api['extract_app'](ipa,root/'extracted')
validate = api['check_bundle']
result = validate(app,source,version,build)
assert len(result['shellSha256']) == 64
for name,data in [('PrivacyInfo.xcprivacy',plistlib.dumps({})),('public/boot.js',b'BOOT'),
        ('capacitor.config.json',b'{}'),('public/extra.js',b'PRIVATE_FIXTURE')]:
    path = app / name
    original = path.read_bytes() if path.exists() else None
    path.write_bytes(data)
    refused(validate,app,source,version,build)
    if original is not None: path.write_bytes(original)
    else: path.unlink()
(app/'public/index.html').unlink()
refused(validate,app,source,version,build)
(app/'public/index.html').write_bytes((source/'public/index.html').read_bytes())
(source/'public/index.html').unlink()
(source/'public/index.html').symlink_to(app/'public/index.html')
refused(validate,app,source,version,build)
`));

test('the release CLI names the failure class when verification dies unexpectedly', () => check(`
if ipa.exists(): ipa.unlink()
ipa.write_bytes(b'PRIVATE_FIXTURE not a zip archive')
result = subprocess.run([sys.executable,'-I','-B',str(script),'--build',build],capture_output=True)
assert result.returncode != 0
assert b'BadZipFile' in result.stderr, result.stderr
assert b'PRIVATE_FIXTURE' not in result.stderr + result.stdout
assert b'Traceback' not in result.stderr
ipa.unlink()
`));

test('the release CLI fails closed on unsigned archives and removes stale evidence', () => check(`
package()
report = ipa_dir.parent / 'release-check.json'
for value in [build,'0','17.0','PRIVATE_FIXTURE']:
    report.write_text('stale')
    result = subprocess.run([sys.executable,'-I','-B',str(script),'--build',value],capture_output=True)
    assert result.returncode != 0
    assert not report.exists()
    assert b'PRIVATE_FIXTURE' not in result.stderr + result.stdout
    assert b'Traceback' not in result.stderr
`));
