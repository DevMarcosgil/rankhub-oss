// test/android.mobile-config.test.js — the committed Android project matches the iOS app: same app id/name,
// verticalagent.app as the only navigation host, FCM scaffolding present without any real Firebase config,
// and the permissions / App Links the Capacitor + push setup need. File checks only (no JDK on CI lint runs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const exists = (p) => fs.existsSync(path.join(root, p));

test('capacitor config allows navigation to verticalagent.app only, on both platforms', () => {
  const c = JSON.parse(read('mobile/capacitor.config.json'));
  assert.equal(c.appId, 'pro.centraltree.rankhub');
  assert.deepEqual(c.server.allowNavigation, ['verticalagent.app']);
});

test('android project: same app id/name, version mirrors the mobile package, gradle wrapper present', () => {
  const gradle = read('mobile/android/app/build.gradle');
  assert.match(gradle, /namespace = "pro\.centraltree\.rankhub"/);
  assert.match(gradle, /applicationId "pro\.centraltree\.rankhub"/);
  const version = JSON.parse(read('mobile/package.json')).version;
  assert.match(gradle, new RegExp(`versionName "${version.replace(/\./g, '\\.')}"`));
  assert.match(gradle, /versionCode 5/);
  const strings = read('mobile/android/app/src/main/res/values/strings.xml');
  assert.match(strings, /<string name="app_name">HarnessBiz<\/string>/);
  assert.match(strings, /<string name="package_name">pro\.centraltree\.rankhub<\/string>/);
  for (const f of ['mobile/android/gradlew', 'mobile/android/gradle/wrapper/gradle-wrapper.jar',
    'mobile/android/gradle/wrapper/gradle-wrapper.properties', 'mobile/android/settings.gradle',
    'mobile/android/app/src/main/java/pro/centraltree/rankhub/MainActivity.java']) {
    assert.ok(exists(f), f);
  }
  assert.match(read('mobile/android/app/src/main/java/pro/centraltree/rankhub/MainActivity.java'),
    /package pro\.centraltree\.rankhub;[\s\S]*extends BridgeActivity/);
});

test('android manifest: push/camera/location/network permissions and verticalagent.app App Links', () => {
  const m = read('mobile/android/app/src/main/AndroidManifest.xml');
  for (const perm of ['INTERNET', 'POST_NOTIFICATIONS', 'CAMERA', 'ACCESS_COARSE_LOCATION', 'ACCESS_FINE_LOCATION', 'ACCESS_NETWORK_STATE']) {
    assert.ok(m.includes(`android.permission.${perm}`), perm);
  }
  assert.match(m, /android:autoVerify="true"/);
  assert.match(m, /android:host="verticalagent\.app"/);
  assert.ok(!m.includes('ops.example.com'), 'no old-domain host in the manifest');
});

test('FCM scaffolding: push plugin carries firebase-messaging, google-services applies only with a real file', () => {
  const mpkg = JSON.parse(read('mobile/package.json'));
  assert.equal(mpkg.dependencies['@capacitor/push-notifications'], '8.1.3');
  assert.equal(mpkg.dependencies['@capacitor/android'], '8.5.2');
  const rootGradle = read('mobile/android/build.gradle');
  assert.match(rootGradle, /classpath 'com\.google\.gms:google-services:4\.4\.4'/);
  const appGradle = read('mobile/android/app/build.gradle');
  assert.match(appGradle, /def servicesJSON = file\('google-services\.json'\)/);
  assert.match(appGradle, /apply plugin: 'com\.google\.gms\.google-services'/);
  // Template only: placeholders, the right package name, and no real-looking Firebase ids.
  const tpl = read('mobile/android/app/google-services.template.json');
  assert.match(tpl, /TEMPLATE ONLY/);
  assert.match(tpl, /"package_name":\s*"pro\.centraltree\.rankhub"/);
  assert.match(tpl, /REPLACE_WITH_FIREBASE/);
  assert.ok(!exists('mobile/android/app/google-services.json'), 'no real google-services.json is committed');
  const ignore = read('mobile/android/.gitignore');
  assert.match(ignore, /^google-services\.json$/m);
  assert.match(ignore, /^app\/google-services\.json$/m);
});

test('gradle buildscript blocks only interpolate properties they define themselves', () => {
  // Gradle compiles and runs a buildscript {} block as a separate first pass,
  // before the script body: a property defined in the body's ext {} is NOT in
  // scope inside buildscript {}. Codemagic Android build #3 (Dec 23, 2026)
  // died on exactly this — roomscan's buildscript classpath interpolated
  // $kotlinVersion, which was defined one block too late, in the body ext.
  // So: every $name a buildscript block interpolates must be defined inside
  // that same block (its own ext {}) or be a Gradle implicit object.
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name === 'build.gradle') files.push(path.relative(root, p));
    }
  };
  walk(path.join(root, 'mobile'));
  assert.ok(files.includes('mobile/plugins/roomscan/android/build.gradle'), 'roomscan gradle file is scanned');
  const blocksOf = (src, keyword) => {
    const blocks = [];
    const re = new RegExp(`\\b${keyword}\\s*\\{`, 'g');
    let m;
    while ((m = re.exec(src))) {
      let depth = 0;
      let i = m.index + m[0].length - 1;
      const start = i;
      for (; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) break;
      }
      blocks.push(src.slice(start, i + 1));
    }
    return blocks;
  };
  const implicits = new Set(['rootProject', 'project', 'gradle', 'buildscript']);
  const offenders = [];
  for (const f of files) {
    const src = read(f).replace(/\/\/[^\n]*/g, '');
    for (const block of blocksOf(src, 'buildscript')) {
      const defined = new Set();
      for (const ext of blocksOf(block, 'ext')) {
        for (const a of ext.matchAll(/(?:^|\n)\s*'?([A-Za-z_]\w*)'?\s*=/g)) defined.add(a[1]);
      }
      for (const a of block.matchAll(/\bext\.([A-Za-z_]\w*)\s*=/g)) defined.add(a[1]);
      for (const r of block.matchAll(/\$\{?\s*([A-Za-z_]\w*)/g)) {
        if (!defined.has(r[1]) && !implicits.has(r[1])) offenders.push(`${f}: $${r[1]}`);
      }
    }
  }
  assert.deepEqual(offenders, [], 'buildscript $properties must be defined inside the buildscript block itself');
});

test('roomscan plugin: every androidx import is covered by a declared dependency at the pinned version', () => {
  // Codemagic Android build #4 (Dec 23, 2026) reached Kotlin compilation and
  // died: RoomScanActivity imports androidx.core.* (ActivityCompat /
  // ContextCompat) and RoomScanPlugin imports androidx.activity.result.*,
  // but the plugin's build.gradle declared neither — the plugin had never
  // been compiled, so its dependency list was never validated. Pin it:
  // every androidx family the plugin's main sources import must be declared
  // in its build.gradle, at the version mobile/android/variables.gradle pins
  // for the app. A new androidx family fails here first, on purpose, so a
  // human extends the map instead of Codemagic finding it.
  const families = {
    'androidx.core': { versionVar: 'androidxCoreVersion', coords: /^androidx\.core:/ },
    'androidx.activity': { versionVar: 'androidxActivityVersion', coords: /^androidx\.activity:/ },
  };
  const vars = read('mobile/android/variables.gradle');
  const pin = (name) => {
    const m = vars.match(new RegExp(`${name} = '([^']+)'`));
    assert.ok(m, `${name} is pinned in variables.gradle`);
    return m[1];
  };
  const srcRoot = path.join(root, 'mobile/plugins/roomscan/android/src/main');
  const imported = new Set();
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.kt')) {
        for (const m of fs.readFileSync(p, 'utf8').matchAll(/^import (androidx\.\w+)\./gm)) imported.add(m[1]);
      }
    }
  };
  walk(srcRoot);
  assert.ok(imported.size > 0, 'roomscan main sources import androidx packages');
  const gradle = read('mobile/plugins/roomscan/android/build.gradle');
  const declared = [...gradle.matchAll(/implementation\s+['"]([\w.\-]+:[\w.\-]+):([^'"]+)['"]/g)]
    .map((m) => ({ coord: `${m[1]}:`, version: m[2] }));
  for (const fam of imported) {
    const rule = families[fam];
    assert.ok(rule, `${fam} is imported by roomscan but has no dependency rule in this test — add one`);
    const hit = declared.find((d) => rule.coords.test(d.coord));
    assert.ok(hit, `${fam} is imported by roomscan but no ${fam} dependency is declared in its build.gradle`);
    assert.equal(hit.version, pin(rule.versionVar), `${fam} dependency must use the ${rule.versionVar} pinned in variables.gradle`);
  }
});

test('codemagic android-debug workflow is manual, unsigned and publishes nothing', () => {
  const y = read('codemagic.yaml');
  const start = y.indexOf('  android-debug:');
  assert.ok(start > 0, 'android-debug workflow exists');
  const block = y.slice(start);
  assert.match(block, /npx cap sync android/);
  assert.match(block, /gradlew assembleDebug/);
  assert.doesNotMatch(block, /triggering:|publishing:|google_play|submit/);
});
