// test/ios.mobile-config.test.js — the Capacitor project is what App Review and the bridge expect: ids, user-agent suffix,
// app-bound domain, usage strings, push + associated-domains entitlements, push delegate methods, permissive licences,
// and no new server dependency. File checks only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const mpkg = JSON.parse(read('mobile/package.json'));
const PINS = {
  '@capacitor/core': '8.5.2', '@capacitor/ios': '8.5.2', '@capacitor/android': '8.5.2', '@capacitor/camera': '8.2.5', '@capacitor/push-notifications': '8.1.3',
  '@capacitor/filesystem': '8.1.4', '@capacitor/geolocation': '8.2.3', '@capacitor/app': '8.1.2', '@capacitor/network': '8.0.1',
  '@capacitor/preferences': '8.0.1', '@capacitor/share': '8.0.3', '@capacitor/status-bar': '8.0.4', '@capacitor/file-transfer': '2.0.6',
  '@aparajita/capacitor-secure-storage': '8.0.1', '@aparajita/capacitor-biometric-auth': '10.0.0',
};

test('mobile/package.json pins external dependencies; their licences are permissive and notices list them', () => {
  // The two first-party plugins link to private packages shipped in this repository.
  const LOCAL = { 'rankhub-camera': 'file:plugins/rankhub-camera', 'rankhub-roomscan': 'file:plugins/roomscan' };
  assert.deepEqual(mpkg.dependencies, { ...PINS, ...LOCAL });
  assert.equal(mpkg.devDependencies['@capacitor/cli'], '8.5.2');
  assert.equal(mpkg.overrides['@capacitor/android'], '8.5.2', 'a plugin dependency that is not two weeks old yet is held back');
  const lock = JSON.parse(read('mobile/package-lock.json'));
  const firstParty = new Set();
  for (const [name, reference] of Object.entries(LOCAL)) {
    const localPath = reference.slice('file:'.length);
    const manifest = JSON.parse(read(`mobile/${localPath}/package.json`));
    assert.equal(manifest.private, true, `${name} is a first-party private package`);
    assert.equal(lock.packages[''].dependencies[name], reference, `lockfile declaration for ${name}`);
    assert.deepEqual(lock.packages[`node_modules/${name}`], { resolved: localPath, link: true });
    assert.equal(lock.packages[localPath]?.version, manifest.version, `lockfile version for ${name}`);
    firstParty.add(localPath);
  }
  const bad = Object.entries(lock.packages).filter(([k, v]) => k && !firstParty.has(k) && !v.dev && v.license && !/^(MIT|ISC|Apache-2\.0|BSD-2-Clause|BSD-3-Clause|0BSD|BlueOak-1\.0\.0|\(MIT OR Apache-2\.0\))$/.test(v.license));
  assert.deepEqual(bad.map(([k, v]) => `${k} ${v.license}`), []);
  for (const [name, version] of Object.entries(PINS)) assert.equal(lock.packages[`node_modules/${name}`]?.version, version, `lockfile pin for ${name}`);
  const notices = read('THIRD_PARTY_NOTICES.md');
  for (const name of [...Object.keys(PINS), '@capacitor/cli']) assert.ok(notices.includes(`| ${name} |`), `THIRD_PARTY_NOTICES.md row for ${name}`);
});

test('SwiftPM local paths give Capacitor and RankHub cameras distinct package identities', () => {
  const swift = read('mobile/ios/App/CapApp-SPM/Package.swift');
  const packages = [...swift.matchAll(/\.package\(name:\s*"([^"]+)",\s*path:\s*"([^"]+)"\)/g)];
  const identities = packages.map(([, , packagePath]) => path.posix.basename(packagePath).toLowerCase());
  const duplicates = [...new Set(identities.filter((identity, index) => identities.indexOf(identity) !== index))];
  assert.deepEqual(duplicates, [], 'each local SwiftPM directory must have a distinct package identity');
  assert.ok(packages.some(([, , packagePath]) => packagePath.endsWith('/node_modules/@capacitor/camera')));
  assert.ok(packages.some(([, name, packagePath]) => name === 'RankhubCamera' && packagePath.endsWith('/plugins/rankhub-camera')));
  assert.match(swift, /\.product\(name: "RankhubCamera", package: "RankhubCamera"\)/);
});

test('root package.json gains no Capacitor dependency (the server side of the app uses node:http2 + node:crypto)', () => {
  const root = JSON.parse(read('package.json'));
  const all = Object.keys({ ...root.dependencies, ...root.devDependencies });
  assert.deepEqual(all.filter((n) => /capacitor|aparajita|apns|apn$/i.test(n)), []);
  assert.ok(!read('src/integrations/apns.js').includes("from 'jsonwebtoken'") && read('src/integrations/apns.js').includes("from 'node:http2'"));
});

test('capacitor.config.json: ids, app-bound domain, user-agent suffix in step with the package version', () => {
  const c = JSON.parse(read('mobile/capacitor.config.json'));
  assert.equal(c.appId, 'pro.centraltree.rankhub'); assert.equal(c.appName, 'HarnessBiz'); assert.equal(c.webDir, 'www');
  assert.deepEqual(c.server.allowNavigation, ['verticalagent.app']);
  assert.equal(c.server.errorPath, 'index.html', 'Ruling R17: a failed page load lands on the bundled boot page, never a WebKit error');
  assert.equal(c.ios.appendUserAgent, `RankHubApp/${mpkg.version}`);
  assert.equal(c.ios.limitsNavigationsToAppBoundDomains, true);
});

test('Info.plist: plain-words usage strings, export compliance, app-bound domain, remote-notification mode', () => {
  const p = read('mobile/ios/App/App/Info.plist');
  for (const k of ['NSCameraUsageDescription', 'NSPhotoLibraryUsageDescription', 'NSPhotoLibraryAddUsageDescription', 'NSLocationWhenInUseUsageDescription', 'NSFaceIDUsageDescription']) {
    const m = new RegExp(`<key>${k}</key>\\s*<string>([^<]{20,})</string>`).exec(p);
    assert.ok(m, `${k} with a sentence`);
  }
  // RoomPlan uses the camera. Location is the photo tag and the job pin, not the scan.
  assert.match(p, /<key>NSCameraUsageDescription<\/key>\s*<string>[^<]*scan a room[^<]*<\/string>/);
  assert.match(p, /<key>NSLocationWhenInUseUsageDescription<\/key>\s*<string>[^<]*photo[^<]*job pin[^<]*<\/string>/);
  assert.match(p, /<key>ITSAppUsesNonExemptEncryption<\/key>\s*<false\/>/);
  assert.match(p, /<key>WKAppBoundDomains<\/key>\s*<array>\s*<string>verticalagent\.app<\/string>\s*<\/array>/);
  assert.match(p, /<key>UIBackgroundModes<\/key>\s*<array>\s*<string>remote-notification<\/string>\s*<\/array>/);
});

test('entitlements wired in both build configurations; push delegate forwards the APNs token to Capacitor', () => {
  const e = read('mobile/ios/App/App/App.entitlements');
  assert.match(e, /<key>aps-environment<\/key>\s*<string>development<\/string>/);
  assert.match(e, /<key>com\.apple\.developer\.associated-domains<\/key>\s*<array>\s*<string>applinks:verticalagent\.app<\/string>/);
  const pbx = read('mobile/ios/App/App.xcodeproj/project.pbxproj');
  assert.equal((pbx.match(/CODE_SIGN_ENTITLEMENTS = App\/App\.entitlements;/g) || []).length, 2);
  assert.ok(!/DEVELOPMENT_TEAM = [A-Z0-9]{10}/.test(pbx), 'no Team ID is committed: signing comes from the build service');
  const d = read('mobile/ios/App/App/AppDelegate.swift');
  assert.match(d, /didRegisterForRemoteNotificationsWithDeviceToken[\s\S]*capacitorDidRegisterForRemoteNotifications/);
  assert.match(d, /didFailToRegisterForRemoteNotificationsWithError[\s\S]*capacitorDidFailToRegisterForRemoteNotifications/);
  const icon = fs.readFileSync(path.join(root, 'mobile/ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png'));
  assert.equal(icon.readUInt32BE(16), 1024); assert.equal(icon.readUInt32BE(20), 1024);
  assert.equal(icon[25], 2, 'App Store icon: 8-bit RGB PNG, no alpha channel (IHDR colour type 2)');
});
