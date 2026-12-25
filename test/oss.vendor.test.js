// test/oss.vendor.test.js — no database. OSS track (2026-10-05): every adopted open-source package is present, pinned,
// permissively licensed, listed in THIRD_PARTY_NOTICES.md and loaded from our own /static/vendor (never a CDN); no
// FullCalendar scheduler / premium / headless-grid package (commercial or AGPL) is anywhere in the tree; the
// linkinator dependency tree is permissive only; the pages that use each library actually load it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const root = path.resolve(import.meta.dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const VENDORED = {
  'Sortable.min.js': { pkg: 'sortablejs', version: '1.15.7', banner: /Sortable 1\.15\.7 - MIT/, sha256: 'bf4241bc73fef7f11c59a283a69fe8051cdd31c6d8ff5a2b9ba219e7831fcf76' },
  'signature_pad.umd.min.js': { pkg: 'signature_pad', version: '5.1.4', banner: /Signature Pad v5\.1\.4[\s\S]{0,120}MIT/, sha256: 'e3ad651350055083e8f635d07598bc3a96f1e7be075977b49067d28803066af4' },
  'fullcalendar.global.min.js': { pkg: 'fullcalendar', version: '6.1.21', banner: /FullCalendar Standard Bundle v6\.1\.21/, sha256: '4e72ff169af857bbb8fee626364949d570424b00df36c01bd087a9580371515e' },
};
const PERMISSIVE = /^(MIT|ISC|0BSD|BSD-2-Clause|BSD-3-Clause|Apache-2\.0|BlueOak-1\.0\.0|Unlicense|CC0-1\.0|Zlib|\(MIT OR CC0-1\.0\))$/;
const BANNED_FC = /(^|\/)(@fullcalendar\/[^/]*(scheduler|premium|resource|timeline|adaptive)[^/]*|fullcalendar-scheduler|@full-ui\/headless-grid)$/;

test('each vendored browser library exists, is the pinned build, and carries its MIT banner', () => {
  for (const [file, v] of Object.entries(VENDORED)) {
    const p = path.join(root, 'public/vendor', file);
    assert.ok(fs.existsSync(p), `${file} missing`);
    assert.ok(fs.statSync(p).size > 10000, `${file} is too small to be the real build`);
    assert.match(fs.readFileSync(p, 'utf8').slice(0, 400), v.banner, `${file} banner`);
    // Byte-identical to the file in the npm tarball (THIRD_PARTY_NOTICES.md records the release and path).
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'), v.sha256, `${file} must be byte-identical to ${v.pkg}@${v.version}`);
  }
  assert.match(read('.gitattributes'), /^public\/vendor\/\*\* -text\r?$/m, 'vendored files are never line-ending converted');
  const fc = read('public/vendor/fullcalendar.global.min.js');
  assert.doesNotMatch(fc, /resourceTimeline|schedulerLicenseKey|ResourceApi/, 'the standard bundle has no scheduler code');
});

test('VERSIONS.md pins every vendored file; THIRD_PARTY_NOTICES.md lists every adopted package with its licence', () => {
  const versions = read('public/vendor/VERSIONS.md');
  const notices = read('THIRD_PARTY_NOTICES.md');
  for (const [file, v] of Object.entries(VENDORED)) {
    assert.ok(versions.includes(`${v.pkg}@${v.version}`) && versions.includes(file), `VERSIONS.md: ${v.pkg}@${v.version} ${file}`);
    assert.match(notices, new RegExp(`\\| ${v.pkg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^|]*\\| ${v.version.replace(/\./g, '\\.')} \\| MIT \\|`), `notice row for ${v.pkg}`);
  }
  assert.match(notices, /\| linkinator \| 7\.6\.1[^|]*\| MIT \|/);
  for (const name of ['glob', 'minimatch', 'minipass', 'path-scurry', 'lru-cache']) assert.ok(notices.includes(name), `BlueOak sub-dependency ${name} listed`);
  assert.match(notices, /BlueOak-1\.0\.0/);
  assert.match(notices, /Permission is hereby granted, free of charge/, 'the MIT licence text is reproduced');
  for (const banned of ['scheduler', 'headless-grid']) assert.ok(notices.includes(banned), `the notice names the banned ${banned} packages`);
});

test('package.json: linkinator ^7.6.1 (8.x needs undici 8 = Node >=22.19; production is 22.18) and undici are server dependencies; browser libraries are vendored, not installed', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.dependencies.linkinator, '^7.6.1');
  assert.match(pkg.dependencies.undici, /^\^7\./);
  for (const name of ['sortablejs', 'signature_pad', 'fullcalendar', '@fullcalendar/core', 'konva', 'ical-generator']) {
    assert.equal(pkg.dependencies[name], undefined, `${name} must not be an npm dependency`);
    assert.equal(pkg.devDependencies?.[name], undefined);
  }
  const installed = JSON.parse(read('node_modules/linkinator/package.json'));
  assert.match(installed.version, /^7\.(6\.[1-9]|6\.\d\d|[7-9]\.|\d\d\.)/, `linkinator ${installed.version} must be at least 7.6.1 and below 8`);
});

test('the lockfile has no banned FullCalendar package and the linkinator tree is permissive only', () => {
  const lock = JSON.parse(read('package-lock.json'));
  const pk = lock.packages;
  for (const key of Object.keys(pk)) assert.doesNotMatch(key.replace(/^.*node_modules\//, ''), BANNED_FC, `banned package in lockfile: ${key}`);
  const resolve = (from, name) => {
    let dir = from;
    for (;;) {
      const k = `${dir ? `${dir}/` : ''}node_modules/${name}`;
      if (pk[k]) return k;
      if (!dir) return null;
      const i = dir.lastIndexOf('/node_modules/');
      dir = i < 0 ? '' : dir.slice(0, i);
    }
  };
  const seen = new Set();
  const walk = (k) => { if (seen.has(k)) return; seen.add(k); for (const n of Object.keys(pk[k].dependencies || {})) { const r = resolve(k, n); if (r) walk(r); } };
  walk('node_modules/linkinator');
  assert.ok(seen.size > 10, `walked ${seen.size} packages`);
  for (const k of seen) assert.match(String(pk[k].license), PERMISSIVE, `${k} has licence ${pk[k].license}`);
});

test('views load the libraries from /static/vendor only, and each feature page loads its library', () => {
  const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
  const cdn = walk(path.join(root, 'views')).filter(f => /(unpkg\.com|cdn\.jsdelivr\.net|cdnjs\.cloudflare\.com)[^"']*(sortable|signature_pad|signature-pad|fullcalendar|linkinator)/i.test(fs.readFileSync(f, 'utf8')));
  assert.deepEqual(cdn, []);
  assert.match(read('views/tools/field-board.ejs'), /\/static\/vendor\/Sortable\.min\.js[\s\S]*\/static\/field-board\.js/, 'Sortable loads before the board script');
  assert.match(read('views/tools/field-job.ejs'), /\/static\/vendor\/Sortable\.min\.js[\s\S]*\/static\/field-checklist-sort\.js/);
  assert.match(read('views/tools/field-dispatch.ejs'), /\/static\/vendor\/fullcalendar\.global\.min\.js/);
  for (const v of ['views/public/_signpad.ejs', 'views/public/sign.ejs']) {
    const s = read(v);
    assert.match(s, /\/static\/vendor\/signature_pad\.umd\.min\.js[\s\S]*\/static\/sign-pad\.js/, `${v} loads signature_pad then our wrapper`);
    assert.doesNotMatch(s, /getContext\('2d'\)/, `${v} no longer hand-draws on the canvas`);
  }
  assert.match(read('views/public/_signpad.ejs'), /signature_strokes: pad\.strokes\(\)/, 'proposal / change order posts the strokes');
  assert.match(read('views/public/sign.ejs'), /name="strokes"/, 'the /sign form posts the strokes');
  assert.match(read('src/routes/proposals.js'), /signature_strokes: b\.signature_strokes/);
  assert.equal((read('src/routes/proposals.js').match(/signature_strokes: b\.signature_strokes/g) || []).length, 2, 'both /p and /c sign routes pass the strokes');
  const board = read('public/field-board.js');
  assert.match(board, /window\.Sortable\.create/); assert.match(board, /expected_status/, 'the drag keeps the revision guard');
});

test('migration 117 is resumable, one ALTER, on the scoped signatures table', () => {
  const sql = read('migrations/117_signature_strokes.sql').replace(/\r\n/g, '\n'); // a Windows checkout may have CRLF
  assert.match(sql.split('\n')[0], /^-- resumable$/);
  const stmts = sql.split(/;\s*\n/).map(s => s.replace(/^\s*--.*$/gm, '').trim()).filter(Boolean);
  assert.deepEqual(stmts, ['ALTER TABLE field_signatures ADD COLUMN strokes MEDIUMTEXT NULL']);
});
