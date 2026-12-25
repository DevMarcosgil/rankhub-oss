import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { filterGroup, filterFileKind, fileKindOf, streamJobZip } from '../src/field/job-files.js';
import { zipRawStream } from '../src/util/zip.js';
import { driveDownloadStream } from '../src/field/files.js';

function chunked(buf, n = 16 * 1024) {
  return Readable.from((async function* () {
    for (let i = 0; i < buf.length; i += n) yield buf.subarray(i, Math.min(i + n, buf.length));
  })());
}
// Independent unzipper: Python's zipfile, not our writer.
function unzip(file) {
  const r = spawnSync('python3', ['-c', `
import json, sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
print(json.dumps([{"name": i.filename, "method": i.compress_type, "data": z.read(i).hex()} for i in z.infolist()]))
`, file], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr || r.stdout || 'unzip failed');
  return JSON.parse(r.stdout).map((e) => ({ name: e.name, method: e.method, data: Buffer.from(e.data, 'hex') }));
}

const areas = [{ id: 1, kind: 'room' }, { id: 2, kind: 'roof' }];
const items = [
  { id: 1, area_id: 1, item_id: null },
  { id: 2, area_id: 2, item_id: null },
  { id: 3, area_id: null, item_id: 9 },
  { id: 4, area_id: null, item_id: null },
];

test('group by room, roof face, or line leaves the ungrouped items out', () => {
  assert.deepEqual(filterGroup(items, 'room', areas).map((i) => i.id), [1]);
  assert.deepEqual(filterGroup(items, 'roof', areas).map((i) => i.id), [2]);
  assert.deepEqual(filterGroup(items, 'line', areas).map((i) => i.id), [3]);
  assert.equal(filterGroup(items, '', areas).length, 4);
});

test('file type filtering only narrows the already visible group and keeps source kinds exact', () => {
  const visible = [{ id: 1, kind: 'photo' }, { id: 2, kind: 'document' }, { id: 3, kind: 'document' }];
  assert.deepEqual(filterFileKind(visible, 'photo'), [visible[0]]);
  assert.deepEqual(filterFileKind(visible, 'document'), visible.slice(1));
  assert.deepEqual(filterFileKind([visible[0]], 'document'), []);
  assert.equal(filterFileKind(visible, ''), visible);
  for (const invalid of ['invoice', 'PHOTO', ['photo', 'document'], {}]) assert.equal(fileKindOf(invalid), '');
  assert.equal(visible.length, 3);
});

test('the job zip streams stored entries one file at a time and never deflates or buffers the archive', async () => {
  const photo = Buffer.from('jpeg-bytes');
  const note = Buffer.alloc(200 * 1024, 0x61);
  note.write('START');
  note.write('END', note.length - 3);
  const sync = zlib.deflateRawSync;
  const concat = Buffer.concat;
  let syncCalls = 0;
  const bigConcats = [];
  zlib.deflateRawSync = () => { syncCalls += 1; throw new Error('sync deflate'); };
  Buffer.concat = (list, len) => {
    const n = len ?? list.reduce((sum, c) => sum + c.length, 0);
    if (n > 64 * 1024) bigConcats.push(n);
    return concat(list, len);
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-job-zip-'));
  const file = path.join(dir, 'out.zip');
  let open = 0;
  let maxOpen = 0;
  const track = (buf) => {
    const s = chunked(buf);
    const orig = s.destroy.bind(s);
    let ended = false;
    s.destroy = (...args) => { if (!ended) { ended = true; open -= 1; } return orig(...args); };
    open += 1;
    maxOpen = Math.max(maxOpen, open);
    return s;
  };
  try {
    const out = fs.createWriteStream(file);
    let chunks = 0;
    let max = 0;
    const zip = streamJobZip({
      entries: [
        { name: 'live.jpg', open: () => track(photo) },
        { name: 'notes.txt', open: () => track(note) },
      ],
    });
    for await (const c of zip) {
      chunks += 1;
      max = Math.max(max, c.length);
      out.write(c);
    }
    await new Promise((resolve, reject) => out.end((e) => (e ? reject(e) : resolve())));
    assert.equal(syncCalls, 0);
    assert.deepEqual(bigConcats, []);
    assert.ok(chunks > 4, 'the archive arrived as more than one chunk');
    assert.ok(max <= 16 * 1024, `a chunk was ${max} bytes`);
    assert.equal(maxOpen, 1, 'only one file stream is open at a time');
    assert.equal(open, 0, 'every file stream was closed');
    const entries = unzip(file);
    assert.deepEqual(entries.map((e) => e.name), ['live.jpg', 'notes.txt']);
    assert.ok(entries.every((e) => e.method === 0), 'stored, not deflated');
    assert.ok(entries[0].data.equals(photo));
    assert.ok(entries[1].data.equals(note));
  } finally {
    zlib.deflateRawSync = sync;
    Buffer.concat = concat;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('closing the zip destroys the file it is reading and does not open the next one', async () => {
  const unhandled = [];
  const onReject = (e) => unhandled.push(e);
  process.on('unhandledRejection', onReject);
  const file = new Readable({ read() {} });
  file.push(Buffer.alloc(32 * 1024, 9));
  let closed = false;
  let openedNext = false;
  file.on('close', () => { closed = true; });
  const zip = streamJobZip({
    entries: [
      { name: 'a.bin', open: () => file },
      { name: 'b.bin', open: () => { openedNext = true; return Readable.from([Buffer.from('next')]); } },
    ],
  });
  zip.on('error', () => {});
  try {
    const it = zip[Symbol.asyncIterator]();
    const first = await it.next();
    assert.equal(first.done, false);
    zip.destroy();
    await new Promise((resolve, reject) => {
      if (file.destroyed) resolve();
      else file.once('close', resolve);
      setTimeout(() => reject(new Error('file stream stayed open')), 1000);
    });
    assert.equal(closed, true);
    assert.equal(openedNext, false);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onReject);
  }
});

test('a file that disappears errors the zip instead of crashing, and an empty file is refused', async () => {
  const broken = streamJobZip({ entries: [{ name: 'gone.bin', open: () => new Readable({ read() { this.destroy(new Error('disk gone')); } }) }] });
  await assert.rejects(async () => { for await (const c of broken) void c; }, /disk gone/);
  const empty = zipRawStream((async function* () { yield { name: 'empty.txt', stream: Readable.from([]) }; })());
  await assert.rejects(async () => { for await (const c of empty) void c; }, (e) => e.code === 'ZIP_EMPTY');
  const capped = zipRawStream((async function* () { yield { name: 'a.bin', stream: chunked(Buffer.alloc(300), 100) }; })(), { maxBytes: 150, tooBig: 'pick fewer' });
  await assert.rejects(async () => { for await (const c of capped) void c; }, /pick fewer/);
});

test('a Drive download is a stream of the body', async () => {
  const http = async () => ({ status: 200, ok: true, body: Readable.toWeb(Readable.from([Buffer.from('abc'), Buffer.from('def')])) });
  const stream = await driveDownloadStream({ http, token: 'test-token', fileId: 'file-1' });
  const parts = [];
  for await (const c of stream) parts.push(Buffer.from(c));
  assert.equal(Buffer.concat(parts).toString(), 'abcdef');
  const missing = await driveDownloadStream({ http: async () => ({ status: 404, ok: false, body: null }), token: 'test-token', fileId: 'gone' });
  assert.equal(missing, null);
});
