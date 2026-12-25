#!/usr/bin/env node
// Builds mobile/www (the bundled shell inside the iPhone app) from repo files only: views/mobile/index.html|boot.js|shell.css and named
// public/ files. No hand-copied HTML (spec §2; Ruling R8). Also keeps the user-agent suffix in step with the version.
// Node built-ins plus public/native-core.js only: the Codemagic job installs packages in mobile/ and runs this from the repo root.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ORIGIN } from '../public/native-core.js';

const root = path.resolve(import.meta.dirname, '..');
const PUBLIC_FILES = ['native-core.js', 'photo-queue.js', 'app.css', 'workspace.css', 'skin-field.css', 'field-workspace.css', 'favicon.svg'];

export function shellAssets({ origin = ORIGIN, startPath = '/field/board', testShim = null } = {}) {
  const version = JSON.parse(fs.readFileSync(path.join(root, 'mobile', 'package.json'), 'utf8')).version;
  const assets = new Map();
  const put = (name, body) => assets.set(name, Buffer.from(body));
  // Plain placeholders, no EJS: this script must run with Node built-ins only.
  put('index.html', fs.readFileSync(path.join(root, 'views', 'mobile', 'index.html'), 'utf8')
    .replace('__VERSION__', version).replace('<!--TEST_SHIM-->', testShim ? '<script src="test-shim.js"></script>' : ''));
  put('boot.js', fs.readFileSync(path.join(root, 'views', 'mobile', 'boot.js'), 'utf8').replace('__ORIGIN__', origin).replace('__START__', startPath));
  put('shell.css', fs.readFileSync(path.join(root, 'views', 'mobile', 'shell.css'), 'utf8'));
  for (const f of PUBLIC_FILES) put(f, fs.readFileSync(path.join(root, 'public', f)));
  if (testShim) {
    put('test-shim.js', `window.Capacitor = { isNativePlatform: () => true, Plugins: {
    Network: { getStatus: async () => ({ connected: ${!!testShim.connected} }) },
    Filesystem: { readFile: async ({ path }) => { const f = ${JSON.stringify(testShim.files || {})}[path]; if (f == null) throw Object.assign(new Error('missing'), { code: 'OS-PLUG-FILE-0008' }); return { data: f }; }, writeFile: async () => ({ uri: 'x' }), deleteFile: async () => {} },
    SecureStorage: { internalGetItem: async ({ prefixedKey }) => ({ data: { rh_device_token: ${testShim.hasToken ? "'fixture'" : 'null'}, rh_faceid: '${testShim.locked ? 1 : 0}', rh_offline_scope: 'fixture-scope' }[prefixedKey] }) },
    BiometricAuthNative: { internalAuthenticate: async () => { throw Error('Cancelled'); } } } };`);
  }
  return { assets, version };
}

const releaseDir = path.join(root, 'mobile', 'www');

export async function buildShell({ outDir = releaseDir, ...options } = {}) {
  const { assets, version } = shellAssets(options);
  fs.mkdirSync(outDir, { recursive: true });
  if (!fs.lstatSync(outDir).isDirectory()) throw new Error('Shell output must be a directory, never a link.');
  const production = path.resolve(outDir) === releaseDir;
  if (production && (options.testShim || (options.origin && options.origin !== ORIGIN) || options.startPath)) {
    throw new Error('Use a temporary directory for test shell overrides.');
  }
  // Never follow a symlink or truncate another file via a hard link on repeated builds.
  for (const name of fs.readdirSync(outDir)) {
    const stat = fs.lstatSync(path.join(outDir, name));
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unexpected link or directory in shell output.');
    if (production && !assets.has(name) && (name !== '.gitkeep' || stat.size)) throw new Error('Unexpected file in mobile/www.');
  }
  for (const [name, bytes] of assets) fs.writeFileSync(path.join(outDir, name), bytes);
  if (production) {
    const cfgPath = path.join(root, 'mobile', 'capacitor.config.json');
    // A text edit, not a JSON rewrite: the file keeps its layout and git sees no change when the suffix is already right.
    const text = fs.readFileSync(cfgPath, 'utf8');
    const next = text.replace(/("appendUserAgent"\s*:\s*")[^"]*(")/, `$1RankHubApp/${version}$2`);
    if (next !== text) fs.writeFileSync(cfgPath, next);
  }
  return { files: [...assets.keys()] };
}

// Run only as a CLI, never when a test imports buildShell.
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const r = await buildShell();
  console.log(`mobile/www: ${r.files.join(', ')}`);
}
