import { identity as tr } from '../src/i18n.js';
// test/roofr-l5.files.pure.test.js - Roofr L5 files finish: RX-w2-37 upload status, RX-w2-44 expiring download link,
// RX-w3-27 PDF section anywhere, RX-w2-46 files reused in proposals. No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
const fr = await import('../src/field/files-rules.js');

test('RX-w2-37 statusView: ready by default, processing, failed with a reason, a stuck file shows failed after 15 minutes', () => {
  const now = Date.parse('2026-11-27T12:00:00Z');
  assert.deepEqual(fr.statusView({}, now), { status: 'ready', note: '' });
  assert.deepEqual(fr.statusView({ status: 'ready' }, now), { status: 'ready', note: '' });
  assert.deepEqual(fr.statusView({ status: 'bogus' }, now), { status: 'ready', note: '' }, 'an unknown value never blocks a file');
  assert.deepEqual(fr.statusView({ status: 'processing', created_at: '2026-11-27T11:55:00Z' }, now), { status: 'processing', note: '' });
  const stuck = fr.statusView({ status: 'processing', created_at: '2026-11-27T11:40:00Z' }, now);
  assert.equal(stuck.status, 'failed'); assert.equal(stuck.note, fr.STALE_NOTE);
  assert.equal(fr.statusView({ status: 'failed', status_error: 'Damaged PDF' }, now).note, 'Damaged PDF');
  assert.match(fr.statusView({ status: 'failed' }, now).note, /can still be downloaded/);
  assert.deepEqual(fr.STATUSES, ['ready', 'processing', 'failed']);
});

test('RX-w2-37 the poll script parses, polls only the status route, and stops', () => {
  const src = readFileSync(new URL('../public/field-doc-status.js', import.meta.url), 'utf8');
  assert.doesNotThrow(() => new Script(src));
  assert.match(src, /\/field\/documents\/status\?project=/);
  assert.match(src, /tries >= 20/);
  assert.doesNotMatch(src, /innerHTML/, 'file notes are written as text, never as HTML');
});

test('RX-w2-37 the list shows the chip and loads the poll only while a file is processing', async () => {
  const { default: ejs } = await import('ejs');
  const file = new URL('../views/tools/field-documents-table.ejs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const row = (over) => ({ id: 7, name: 'plan.pdf', mime: 'application/pdf', size_label: '1 KB', download_url: '/field/documents/7/download', inline: true, folder_id: null, access: 'team', drive: 'pending', created_et: 'now', status_view: 'ready', status_note: '', ...over });
  const render = (rows) => ejs.renderFile(file, { tr, rows, folders: [], post: '/field/documents', hidden: a => `<input name="action" value="${a}">`, pid: 3, access: ['team'], archived: false, showJob: false, is_owner: true, can_edit: true, asset: p => p });
  const busy = await render([row({ status_view: 'processing' })]);
  assert.match(busy, /data-doc-status="7">checking</); assert.match(busy, /field-doc-status\.js/); assert.match(busy, /data-ids="7"/);
  const done = await render([row({ page_count: 3 })]);
  assert.doesNotMatch(done, /field-doc-status\.js/); assert.doesNotMatch(done, /data-doc-status=/); assert.match(done, /3 pages/);
  const failed = await render([row({ status_view: 'failed', status_note: 'Damaged <b>PDF</b>' })]);
  assert.match(failed, /needs attention/); assert.match(failed, /Damaged &lt;b&gt;PDF&lt;\/b&gt;/); assert.doesNotMatch(failed, /field-doc-status\.js/);
});

test('RX-w2-44 download token: round trip, 10 minutes, tampered / expired / wrong purpose / malformed all fail the same way', async () => {
  const dl = await import('../src/field/document-link.js');
  const { signSession } = await import('../src/auth.js');
  const now = Date.parse('2026-11-27T12:00:00Z');
  const m = dl.mintDownloadToken({ workspaceId: 4, projectId: 9, jobId: null, documentId: 31 }, now);
  assert.equal(m.expires_in_seconds, 600); assert.equal(m.expires_at, '2026-11-27T12:10:00.000Z');
  assert.equal(m.path, `/dl/${m.token}`); assert.equal(dl.tokenOfPath(m.path), m.token); assert.equal(dl.tokenOfPath(`${m.path}?x=1`), m.token);
  assert.equal(dl.tokenOfPath('/dl/short'), null); assert.equal(dl.tokenOfPath(`/dl/${m.token}/more`), null);
  const c = dl.verifyDownloadToken(m.token, now + 599000);
  assert.deepEqual([c.w, c.pr, c.j, c.d], [4, 9, 0, 31]);
  assert.equal(dl.verifyDownloadToken(m.token, now + 600001), null, 'expired');
  const [body, sig] = m.token.split('.');
  const flip = (t, i) => t.slice(0, i) + (t[i] === 'A' ? 'B' : 'A') + t.slice(i + 1);
  assert.equal(dl.verifyDownloadToken(`${flip(body, 5)}.${sig}`, now), null, 'body changed');
  assert.equal(dl.verifyDownloadToken(`${body}.${flip(sig, 3)}`, now), null, 'signature changed');
  const other = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url')), w: 5 })).toString('base64url');
  assert.equal(dl.verifyDownloadToken(`${other}.${sig}`, now), null, 'another workspace with the old signature');
  assert.equal(dl.verifyDownloadToken(signSession({ uid: 1, wid: 4, sv: 0, exp: now + 1e6 }), now), null, 'a session cookie is not a download link');
  for (const bad of ['', 'x', 'a.b', `${body}.`, `.${sig}`, null, undefined, 42, `${body}.${sig}.${sig}`]) assert.equal(dl.verifyDownloadToken(bad, now), null);
  const job = dl.mintDownloadToken({ workspaceId: 4, projectId: 9, jobId: 12, documentId: 31 }, now);
  assert.equal(dl.verifyDownloadToken(job.token, now).j, 12);
});
