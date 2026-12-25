#!/usr/bin/env node
// Offline release checks. The iOS workers install only mobile/ dependencies.
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { shellAssets } from './mobile-shell.mjs';

const mobile = path.resolve(import.meta.dirname, '../mobile');
const native = path.join(mobile, 'ios/App/App');
const load = (file) => fs.readFileSync(file, 'utf8');
const version = JSON.parse(load(path.join(mobile, 'package.json'))).version;
const appId = 'pro.centraltree.rankhub';
const host = 'verticalagent.app';
export const PLUGIN_CLASSES = [
  'BiometricAuthNative', 'SecureStorage', 'AppPlugin', 'CAPCameraPlugin', 'FileTransferPlugin',
  'FilesystemPlugin', 'GeolocationPlugin', 'CAPNetworkPlugin', 'PreferencesPlugin', 'PushNotificationsPlugin',
  'SharePlugin', 'StatusBarPlugin', 'RankHubCameraPlugin', 'RoomScanPlugin',
];

// Never print untrusted file names, config contents, or matched values in build logs.
class PreflightError extends Error {}
function requireCheck(ok, message) {
  if (!ok) throw new PreflightError(message);
}

const credentials = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:[sr]k_(?:live|test)_|whsec_|gh[pousr]_|github_pat_|AKIA)[\w-]{12,}|(?:api[_-]?key|access[_-]?token|password|secret)["']?\s*[:=]\s*["'][^"']+["']/i;
export function checkContent(text) {
  requireCheck(!credentials.test(text), 'Possible credential in app resources. Review locally.');
  requireCheck(!/__(ORIGIN|START|VERSION)__|test-shim\.js/.test(text), 'Unresolved shell placeholder or test fixture.');
  for (const url of text.match(/https?:\/\/[^/\s"'<>)]*/gi) || []) {
    requireCheck([ 'https://' + host, 'http://www.w3.org', 'https://www.w3.org' ].includes(url), 'Unexpected shell origin.');
  }
}

function regular(file) {
  const stat = fs.lstatSync(file);
  requireCheck(stat.isFile() && stat.nlink === 1, 'Unexpected link or directory in app resources.');
  return stat;
}

export function checkBundle(dir, synced = false) {
  requireCheck(fs.lstatSync(dir).isDirectory(), 'Unexpected shell directory link.');
  const { assets } = shellAssets();
  const extras = synced ? ['.gitkeep', 'cordova.js', 'cordova_plugins.js'] : ['.gitkeep'];
  for (const name of fs.readdirSync(dir)) {
    const stat = regular(path.join(dir, name));
    requireCheck(assets.has(name) || (extras.includes(name) && stat.size === 0), 'Unexpected shell file or nonempty placeholder.');
  }
  for (const [name, bytes] of assets) {
    const file = path.join(dir, name);
    requireCheck(fs.existsSync(file) && regular(file).size === bytes.length && bytes.equals(fs.readFileSync(file)),
      'Missing or stale shell asset ' + name);
    checkContent(bytes.toString('utf8'));
  }
  return assets.size;
}

export function checkConfig(config, synced = false) {
  // appName is the launched product's display name (HarnessBiz since the Dec 23, 2026
  // rename, pinned in test/marketing.rename-harnessbiz.pure.test.js); appId and the
  // RankHubApp user-agent stay RankHub on purpose. Keep this literal in the rename sweep.
  const release = {
    appId, appName: 'HarnessBiz', webDir: 'www',
    server: { allowNavigation: [host], errorPath: 'index.html' },
    ios: { appendUserAgent: 'RankHubApp/' + version, limitsNavigationsToAppBoundDomains: true, contentInset: 'never' },
    plugins: { PushNotifications: { presentationOptions: ['badge', 'sound', 'alert'] }, CapacitorHttp: { enabled: false } },
  };
  const actual = { ...config };
  if (synced) {
    requireCheck(Array.isArray(actual.packageClassList) && isDeepStrictEqual([...actual.packageClassList].sort(), [...PLUGIN_CLASSES].sort()),
      'Unexpected native plugin list. Check package pins and sync.');
    delete actual.packageClassList;
  }
  requireCheck(isDeepStrictEqual(actual, release), 'Unexpected Capacitor configuration. Check the release origin, version and settings.');
}

export function checkProject() {
  const project = load(path.join(native, '../App.xcodeproj/project.pbxproj'));
  const info = load(path.join(native, 'Info.plist'));
  const privacy = load(path.join(native, 'PrivacyInfo.xcprivacy'));
  const entitlements = load(path.join(native, 'App.entitlements'));
  const swiftPackage = load(path.join(native, '../CapApp-SPM/Package.swift'));
  requireCheck(/^\d+\.\d+\.\d+$/.test(version), 'Use a three-part numeric release version.');
  const lock = JSON.parse(load(path.join(mobile, 'package-lock.json')));
  requireCheck(lock.version === version && lock.packages?.['']?.version === version, 'Check the mobile lock version.');
  requireCheck(project.split('MARKETING_VERSION = ' + version + ';').length === 3, 'Check both Xcode release versions.');
  requireCheck(project.split('PRODUCT_BUNDLE_IDENTIFIER = ' + appId + ';').length === 3, 'Check the app bundle identifier.');
  requireCheck(/WKAppBoundDomains<\/key>\s*<array>\s*<string>verticalagent\.app<\/string>\s*<\/array>/.test(info) &&
    entitlements.includes('<string>applinks:' + host + '</string>') && !info.includes('NSAllowsArbitraryLoads'),
  'Check the native app-bound domain, Universal Links and transport settings.');
  for (const key of ['Camera', 'Microphone', 'PhotoLibrary', 'PhotoLibraryAdd', 'LocationWhenInUse', 'FaceID']) {
    requireCheck(new RegExp('NS' + key + 'UsageDescription</key>\\s*<string>[^<]{20,}</string>').test(info), 'Missing usage description for ' + key);
  }
  const resources = project.split('Begin PBXResourcesBuildPhase section')[1]?.split('End PBXResourcesBuildPhase section')[0];
  requireCheck(resources?.includes('PrivacyInfo.xcprivacy in Resources') && project.includes('path = PrivacyInfo.xcprivacy;'),
    'Add PrivacyInfo.xcprivacy to the app target resources.');
  for (const [category, reason] of [['UserDefaults', 'CA92.1'], ['FileTimestamp', 'C617.1']]) {
    requireCheck(privacy.split('</dict>').some(entry => entry.includes('NSPrivacyAccessedAPICategory' + category + '</string>') &&
      entry.includes('<key>NSPrivacyAccessedAPITypeReasons</key>') && entry.includes('<string>' + reason + '</string>')),
    'Check privacy reasons for ' + category);
  }
  requireCheck(swiftPackage.includes('.iOS(.v16)') && project.split('IPHONEOS_DEPLOYMENT_TARGET = 16.0;').length === 5,
    'Align the Swift package and iOS deployment target.');
  for (const text of [info, project, privacy, entitlements]) requireCheck(!credentials.test(text), 'Possible credential in native metadata.');
}

function verify(synced) {
  checkProject();
  const configFile = path.join(synced ? native : mobile, 'capacitor.config.json');
  regular(configFile);
  checkConfig(JSON.parse(load(configFile)), synced);
  const count = checkBundle(synced ? path.join(native, 'public') : path.join(mobile, 'www'), synced);
  console.log('Verified ' + count + ' shell files and ' + (synced ? PLUGIN_CLASSES.length + ' iOS plugins' : 'source configuration') + ' for ' + version + '. Unsigned.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    requireCheck(!args.length || (args.length === 1 && args[0] === '--synced'), 'Expected only the optional --synced flag.');
    verify(args.length > 0);
  } catch (error) {
    console.error(error instanceof PreflightError ? error.message : 'Cannot read mobile release files. Check JSON, project files and sync state.');
    process.exitCode = 1;
  }
}
