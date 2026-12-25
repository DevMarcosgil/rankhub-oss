import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const read = f => fs.readFileSync(f,'utf8');
const get = () => import('../scripts/mobile-release.mjs');
const version = JSON.parse(read('mobile/package.json')).version;
const workflow = read('codemagic.yaml');
test('native release version matches the shell, workspace lock and both Xcode configurations', () => {
  const lock = JSON.parse(read('mobile/package-lock.json'));
  assert.equal(lock.version,version);
  assert.equal(lock.packages[''].version,version);
  const xcode = read('mobile/ios/App/App.xcodeproj/project.pbxproj');
  assert.equal(xcode.split('MARKETING_VERSION = '+version+';').length,3);
  assert.equal(JSON.parse(read('mobile/capacitor.config.json')).ios.appendUserAgent, 'RankHubApp/'+version);
});

test('the newest ios-v release tag matches the mobile version (fails before Codemagic does)', () => {
  let tags = [];
  try {
    tags = execFileSync('git', ['tag', '-l', 'ios-v*'], { encoding: 'utf8' })
      .split('\n').map(s => s.trim()).filter(Boolean)
      .sort((a, b) => a.slice(5).localeCompare(b.slice(5), undefined, { numeric: true }));
  } catch { /* no git metadata available: nothing to pin against */ }
  if (!tags.length) return;
  assert.equal(tags[tags.length - 1], 'ios-v' + version);
});

test('a signed run is bound to the checked out revision and correct version tag', async () => {
  const { verifySource } = await get();
  const source = { head:'a'.repeat(40), commit:'a'.repeat(40), tag:'ios-v'+version, version, clean:true };
  assert.equal(verifySource(source), source.head);
  assert.equal(verifySource({...source,tag:undefined}),source.head);
  for(const bad of [{head:'b'.repeat(40)},{commit:''},{tag:'ios-v0.0.0'},{tag:'ios-v'+version+'\n'},{clean:false},{head:'bad',commit:'bad'}]){
    assert.throws(()=>verifySource({...source,...bad}));
  }
});

test('build counter is above both sources, never reuses builds through four and refuses ambiguous output', async () => {
  const { nextBuild } = await get();
  assert.equal(nextBuild('1','0'),5);
  assert.equal(nextBuild('009','101'),102);
  assert.equal(nextBuild('509','011'),510);
  for(const s of ['',' ',null,undefined,'9a','-1','1.2','1\n2','9007199254740992']) {
    assert.throws(()=>nextBuild(s,'7'));
    assert.throws(()=>nextBuild('7',s));
  }
});

test('both signed workflows check revision before dependencies and verify the actual IPA before upload', () => {
  const signed = workflow.split('  ios-testflight:')[1];
  assert.match(signed,/mobile-release\.mjs source[\s\S]*?npm ci/);
  assert.doesNotMatch(signed,/get-latest-build-number[^\n]*\|\| true/);
  assert.equal(signed.match(/mobile-release\.mjs number/g)?.length,2);
  assert.match(signed,/xcode-project build-ipa[\s\S]*?python3 scripts\/mobile-archive-check\.py --build "\$NUM"[\s\S]*?publishing:/);
  assert.ok(signed.includes('build/ios/release-check.json'));
  assert.ok(!signed.includes('| $BUILD_NUMBER |'));
});
