// test/pm-photos.pure.test.js — Listing photos (2026-11-01), no database, no network: the drop caps, ids, QA chips, queue
// words, the 409 notice round trip, the disclose rule on create/edit, safe names, who may open the screen, and the lux error
// mapping (no key, no host in any message). Every address and file name is a fake fixture.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LUX_CAPS, MB, checkDrop, validId, validVersion, luxConfigured, chipsFor, jobView, queueView, encodeNotice, decodeNotice,
  createBody, patchBody, zipName, headerFilename, accessProblem, pageUrl, originalType, extOf,
} from '../src/realty/lux-photos.js';
import { errorFromResponse, LuxError, luxSettings, createLuxClient } from '../src/realty/lux-client.js';

const TOKEN = 'fixture-admin-token-0123456789';

test('checkDrop: the lux-photo caps (40 files, 300 MB a drop, 60 MB a photo, its extensions) answer in plain words', () => {
  assert.equal(checkDrop([{ name: 'kitchen.jpg', size: 2 * MB }, { name: 'den.HEIC', size: 3 * MB }, { name: 'yard.cr3', size: 30 * MB }]), null);
  assert.match(checkDrop([]), /at least one photo/);
  assert.match(checkDrop(Array.from({ length: 41 }, (_, i) => ({ name: `p${i}.jpg`, size: 10 }))), /at most 40/);
  assert.equal(checkDrop(Array.from({ length: 40 }, (_, i) => ({ name: `p${i}.jpg`, size: 10 }))), null, 'exactly 40 is fine');
  assert.match(checkDrop([{ name: 'notes.pdf', size: 10 }]), /notes\.pdf is not a photo/);
  assert.match(checkDrop([{ name: 'big.jpg', size: 61 * MB }]), /60 MB or less/);
  assert.match(checkDrop([{ name: 'zero.jpg', size: 0 }]), /empty/);
  assert.match(checkDrop(Array.from({ length: 6 }, (_, i) => ({ name: `p${i}.dng`, size: 55 * MB }))), /300 MB at most/);
  assert.equal(LUX_CAPS.maxFiles, 40); assert.equal(LUX_CAPS.maxBatchBytes, 300 * MB); assert.equal(LUX_CAPS.maxFileBytes, 60 * MB);
});

test('ids: lux hex ids pass; anything that could change the path does not', () => {
  assert.ok(validId('a1b2c3d4e5f6'));
  for (const bad of ['', '../x', 'a/b', 'a.b', 'a%2F', 'x'.repeat(65), null, 12]) assert.equal(validId(bad), false, String(bad));
  assert.ok(validVersion('latest')); assert.ok(!validVersion('latest/../x'));
});

test('luxConfigured: both values needed, and the URL must be http(s)', () => {
  assert.equal(luxConfigured({ apiUrl: '', adminToken: '' }), false);
  assert.equal(luxConfigured({ apiUrl: 'https://photos.example.test', adminToken: '' }), false);
  assert.equal(luxConfigured({ apiUrl: '', adminToken: TOKEN }), false);
  assert.equal(luxConfigured({ apiUrl: 'ftp://x.test', adminToken: TOKEN }), false);
  assert.equal(luxConfigured({ apiUrl: 'https://photos.example.test', adminToken: TOKEN }), true);
  assert.equal(luxSettings({ apiUrl: '', adminToken: '' }), null);
  assert.throws(() => createLuxClient(null), (e) => e instanceof LuxError && e.code === 'not_configured' && /not connected yet/.test(e.message));
});

test('chipsFor: status, room, tilt, style, gate, disclosure, then fails / reviews / warnings', () => {
  const chips = chipsFor({ qa_status: 'REVIEW', class: 'kitchen', gate_rc: 2, disclosure_required: true, record: { fails: ['blown window'], reviews: ['tilt'], warnings: ['noise'], stats: { tilt_deg: 1.234 }, style_score: 0.5 } });
  assert.deepEqual(chips.map((c) => c.label), ['Needs a look', 'kitchen', 'tilt 1.2°', 'style 0.50', 'Disclosure check failed', 'Changed: needs disclosure', 'blown window', 'tilt', 'noise']);
  assert.deepEqual(chips.map((c) => c.tone), ['warn', '', '', '', 'bad', 'accent', 'bad', 'warn', '']);
  assert.equal(chipsFor({ qa_status: 'PASS', gate_rc: 0, record: {} })[0].label, 'Passed checks');
  assert.equal(chipsFor({ qa_status: 'PASS', gate_rc: 0, record: {} }).length, 1, 'gate 0 adds no chip');
  assert.deepEqual(chipsFor(null), []);
});

test('queue: plain stage words, clamped progress, offline when worker.online is not true', () => {
  const v = queueView({ jobs: [{ id: 'j1', filename: 'den.jpg', status: 'running', stage: 'verticals', progress: 140, attempts: 2 }, { id: 'j2', filename: 'yard.jpg', status: 'failed', stage: 'failed', progress: -3, error: 'engine exit 1' }], worker: { online: false, last_seen: '2026-11-01T12:00:00+00:00' } });
  assert.equal(v.online, false); assert.equal(v.active, 1); assert.equal(v.lastSeen, '2026-11-01T12:00:00+00:00');
  assert.equal(v.jobs[0].stage, 'Straightening walls'); assert.equal(v.jobs[0].progress, 100); assert.equal(v.jobs[0].attempt, 2); assert.equal(v.jobs[0].statusLabel, 'Working');
  assert.equal(v.jobs[1].progress, 0); assert.equal(v.jobs[1].tone, 'bad'); assert.equal(v.jobs[1].error, 'engine exit 1');
  assert.equal(queueView({ jobs: [], worker: {} }).online, false, 'no worker info = offline');
  assert.equal(queueView({ jobs: [], worker: { online: 'yes' } }).online, false, 'only true is online');
  assert.equal(jobView({ status: 'queued', stage: 'queued' }).stage, 'Waiting for the photo editor');
});

test('notice: the 409 problems survive the trip through the URL; junk decodes to null', () => {
  const problems = ['den.jpg: altered image needs its disclosed pair (caption + original) before delivery', 'yard.jpg: disclosure gate rc=3'];
  assert.deepEqual(decodeNotice(encodeNotice({ problems, message: 'Not delivered.' })), { problems, message: 'Not delivered.' });
  for (const junk of ['', '!!!', Buffer.from('{"problems":5}').toString('base64url'), 'x'.repeat(17000), null]) assert.equal(decodeNotice(junk), null);
});

test('disclose is only what the person chose: create sends the box, edit sends disclose only when it changed', () => {
  assert.deepEqual(createBody({ address: ' 1 Test Way ', look: 'warm', disclose: ['0', '1'] }), { address: '1 Test Way', look: 'warm', disclose: true });
  assert.equal(createBody({ address: 'x', look: 'airy', disclose: '0' }).disclose, false, 'unticked box = false, said out loud');
  assert.throws(() => createBody({ look: 'neon' }), /Pick a look/);
  assert.deepEqual(patchBody({ address: 'A', look: 'natural', disclose: '1', disclose_was: '1' }), { address: 'A', look: 'natural' }, 'unchanged disclose is not sent');
  assert.deepEqual(patchBody({ disclose: '0', disclose_was: '1' }), { disclose: false });
  assert.deepEqual(patchBody({ disclose: '1', disclose_was: '0' }), { disclose: true });
  assert.deepEqual(patchBody({ disclose: '0' }), {}, 'no disclose_was (an old form, an API caller) = never touched');
  assert.throws(() => patchBody({ look: 'neon' }), /Pick a look/);
});

test('names: zip and header file names cannot break a header; original types are fixed by extension', () => {
  assert.equal(zipName('attachment; filename="12-Main-St-mls.zip"', 'x'), '12-Main-St-mls.zip');
  assert.equal(zipName('attachment; filename="bad\\"name"', 'lid-mls'), 'bad.zip');
  assert.equal(zipName('', 'abc-web'), 'abc-web.zip');
  assert.equal(headerFilename('a"b\r\nc\\d.jpg'), 'a_b c_d.jpg');
  assert.equal(originalType('IMG_1.HEIC'), 'image/heic'); assert.equal(originalType('raw.cr3'), 'application/octet-stream'); assert.equal(extOf('x.JPEG'), 'jpeg');
});

test('accessProblem: Property Management on, the owner workspace, and owner or admin', () => {
  assert.equal(accessProblem({ plan: 'internal', isAdmin: true, hasPm: true }), null);
  assert.match(accessProblem({ plan: 'internal', isAdmin: false, hasPm: true }).message, /owner and admins/);
  assert.match(accessProblem({ plan: 'pro', isAdmin: true, hasPm: true }).message, /owner workspace/);
  assert.match(accessProblem({ plan: 'internal', isAdmin: true, hasPm: false }).message, /Property Management is not enabled/);
  assert.equal(pageUrl({ project: 3, listing: 'abc', empty: '' }), '/pm/listing-photos?project=3&listing=abc');
});

test('errorFromResponse: every status gets a plain sentence; the key and any address never appear', () => {
  const e401 = errorFromResponse(401, { detail: 'admin token required' }, TOKEN);
  assert.equal(e401.code, 'unauthorized'); assert.ok(!e401.message.includes(TOKEN));
  const e409 = errorFromResponse(409, { detail: { problems: ['den.jpg: disclosure gate rc=1', `leak ${TOKEN} https://photos.example.test/x`] } }, TOKEN);
  assert.equal(e409.code, 'blocked'); assert.equal(e409.problems[0], 'den.jpg: disclosure gate rc=1');
  assert.ok(!e409.problems[1].includes(TOKEN) && !e409.problems[1].includes('photos.example.test'), 'redacted');
  assert.equal(errorFromResponse(409, { detail: 'nothing approved yet' }).problems[0], 'nothing approved yet');
  assert.match(errorFromResponse(413, { detail: 'at most 40 files per drop' }).message, /at most 40 files per drop/);
  assert.equal(errorFromResponse(415, { detail: 'unsupported file type: x.pdf' }).code, 'unsupported');
  assert.equal(errorFromResponse(422, { detail: [{ loc: ['body'], msg: 'x' }] }).message, 'The photo service did not accept those values.');
  assert.equal(errorFromResponse(404, null).code, 'not_found');
  assert.match(errorFromResponse(503, null).message, /error 503/);
});
