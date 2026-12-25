// WordPress delivery honesty (Fix-it lane, 2026-11-30). The bug being pinned shut: the old send
// path trusted the POST response, turned any redirect into a bare "Redirect limit exceeded"
// (redirect:'error'), and both routes swallowed the error in an empty catch — so RankHub could
// report "already sent" for a draft that never existed in WordPress, with no error recorded
// anywhere. src/integrations/wordpress.js now resolves a create only after the draft reads back
// with the same ID and status 'draft', and every failure carries the real reason plus a
// `definitive` flag (definitive = WordPress answered and refused, nothing was created, a retry
// is safe; not definitive = outcome unknown, never auto-retry).
//
// The round-trip test runs against a LOCAL WP STAND-IN (a node http server on 127.0.0.1 that
// speaks just enough wp-json). It is NOT live verification against acmeroofing.example: the
// production WordPress credential is sealed in the production vault and is not reachable from
// the test environment. Live verification stays an owner-side check after deploy.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createDraft, getObject, deleteObject, WordPressError } from '../src/integrations/wordpress.js';

const CONN = { url: 'https://wp.example.com', username: 'editor', password: 'application-password' };
const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('createDraft: resolves only after the read-back shows the same draft', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    if ((opts.method || 'GET') === 'POST') return jsonRes({ id: 7, status: 'draft' }, 201);
    return jsonRes({ id: 7, status: 'draft' });
  };
  const post = await createDraft(CONN, { title: 'T', content: '<p>x</p>' }, fetchImpl);
  assert.equal(post.id, 7);
  assert.equal(calls.length, 2, 'POST + read-back GET');
  assert.equal(JSON.parse(calls[0].opts.body).status, 'draft', 'creates are hard-coded drafts');
  assert.equal(calls[0].opts.redirect, 'manual', 'redirects are reported, never followed');
  assert.match(calls[1].url, /\/wp-json\/wp\/v2\/posts\/7\?context=edit$/);
});

test('createDraft: a WordPress refusal surfaces its own code and message, definitively', async () => {
  const fetchImpl = async () => jsonRes({ code: 'rest_forbidden', message: 'Sorry, you are not allowed to create posts.' }, 403);
  await assert.rejects(() => createDraft(CONN, { title: 'T', content: 'x' }, fetchImpl), (e) => {
    assert.ok(e instanceof WordPressError);
    assert.equal(e.definitive, true, 'a 403 answer means nothing was created');
    assert.match(e.message, /HTTP 403, rest_forbidden/);
    assert.match(e.message, /not allowed to create posts/);
    return true;
  });
});

test('createDraft: a redirect is a definitive, explained failure — never followed, never a bare "limit exceeded"', async () => {
  const fetchImpl = async () => new Response('', { status: 301, headers: { location: 'https://www.wp.example.com/wp-json/wp/v2/posts' } });
  await assert.rejects(() => createDraft(CONN, { title: 'T', content: 'x' }, fetchImpl), (e) => {
    assert.equal(e.definitive, true);
    assert.match(e.message, /redirected the request \(HTTP 301/);
    assert.match(e.message, /canonical/);
    assert.doesNotMatch(e.message, /Redirect limit exceeded/);
    return true;
  });
});

test('createDraft: a read-back that cannot find the draft is NOT a success and NOT definitive', async () => {
  const fetchImpl = async (url, opts) => ((opts.method || 'GET') === 'POST'
    ? jsonRes({ id: 9, status: 'draft' }, 201)
    : jsonRes({ code: 'rest_post_invalid_id', message: 'Invalid post ID.' }, 404));
  await assert.rejects(() => createDraft(CONN, { title: 'T', content: 'x' }, fetchImpl), (e) => {
    assert.equal(e.definitive, false, 'the create may have landed; a blind retry could duplicate');
    assert.match(e.message, /read-back check failed/);
    return true;
  });
});

test('createDraft: a transport failure is not definitive and keeps the underlying reason', async () => {
  const fetchImpl = async () => { throw new Error('Request timed out'); };
  await assert.rejects(() => createDraft(CONN, { title: 'T', content: 'x' }, fetchImpl), (e) => {
    assert.equal(e.definitive, false);
    assert.match(e.message, /Request timed out/);
    return true;
  });
});

test('createDraft: a post saved as anything but a draft is reported, never counted', async () => {
  const fetchImpl = async () => jsonRes({ id: 11, status: 'publish' }, 201);
  await assert.rejects(() => createDraft(CONN, { title: 'T', content: 'x' }, fetchImpl), (e) => {
    assert.equal(e.definitive, false);
    assert.match(e.message, /saved the post as "publish", not as a draft/);
    return true;
  });
});

// ---- LOCAL WP STAND-IN round trip (not the live site — see the header note) ----
const standin = { posts: new Map(), nextId: 100 };
let server; let standinUrl;
before(async () => {
  server = http.createServer((req, res) => {
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const auth = req.headers.authorization || '';
    const decoded = auth.startsWith('Basic ') ? Buffer.from(auth.slice(6), 'base64').toString() : '';
    if (decoded !== 'muse:standin-app-password') return send(401, { code: 'rest_not_logged_in', message: 'You are not currently logged in.' });
    const u = new URL(req.url, 'http://standin');
    const m = u.pathname.match(/^\/wp-json\/wp\/v2\/posts(?:\/(\d+))?$/);
    if (!m) return send(404, { code: 'rest_no_route', message: 'No route was found matching the URL and request method.' });
    if (req.method === 'POST' && !m[1]) {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const body = JSON.parse(raw || '{}');
        const id = standin.nextId++;
        const post = { id, status: body.status || 'draft', title: { raw: body.title, rendered: body.title }, content: { raw: body.content, rendered: body.content } };
        standin.posts.set(id, post);
        return send(201, { id, status: post.status });
      });
      return;
    }
    const post = standin.posts.get(Number(m[1]));
    if (req.method === 'GET') return post ? send(200, post) : send(404, { code: 'rest_post_invalid_id', message: 'Invalid post ID.' });
    if (req.method === 'DELETE') { standin.posts.delete(Number(m[1])); return send(200, { deleted: true }); }
    return send(405, { code: 'rest_no_method', message: 'Method not allowed.' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  standinUrl = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await new Promise((r) => server.close(r)); });

test('STAND-IN round trip: TEST draft created, independently read back, deleted, gone', async () => {
  const conn = { url: standinUrl, username: 'muse', password: 'standin-app-password' };
  const fetchImpl = (url, opts) => fetch(url, opts); // plain fetch: the stand-in is local, no SSRF guard needed
  const post = await createDraft(conn, { title: 'TEST — RankHub send-path verification, delete me', content: '<p>Stand-in verification draft.</p>' }, fetchImpl);
  assert.ok(post.id >= 100);
  // Independent read: raw HTTP, not the module under test.
  const raw = await fetch(`${standinUrl}/wp-json/wp/v2/posts/${post.id}?context=edit`, { headers: { Authorization: `Basic ${Buffer.from('muse:standin-app-password').toString('base64')}` } });
  assert.equal(raw.status, 200);
  const body = await raw.json();
  assert.equal(body.status, 'draft');
  assert.equal(body.title.raw, 'TEST — RankHub send-path verification, delete me');
  // Delete it and prove it is gone.
  assert.equal(await deleteObject(conn, 'posts', post.id, fetchImpl), true);
  await assert.rejects(() => getObject(conn, 'posts', post.id, fetchImpl), /HTTP 404/);
  assert.equal(standin.posts.size, 0, 'the stand-in holds nothing after the round trip');
});

test('STAND-IN: a wrong app password fails definitively with the WordPress reason', async () => {
  const conn = { url: standinUrl, username: 'muse', password: 'wrong-password' };
  const fetchImpl = (url, opts) => fetch(url, opts);
  await assert.rejects(() => createDraft(conn, { title: 'TEST — should never land', content: 'x' }, fetchImpl), (e) => {
    assert.equal(e.definitive, true);
    assert.match(e.message, /HTTP 401, rest_not_logged_in/);
    return true;
  });
  assert.equal(standin.posts.size, 0, 'nothing was created');
});
