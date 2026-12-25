// test/safe-fetch.status.test.js — a remote server's odd answer must reject the fetch, not throw inside a socket event and take the process down.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { safeFetch } from '../src/util/safe-fetch.js';

function fakeRequest(statusCode) {
  return mock.method(http, 'request', (...args) => {
    const onResponse = args.at(-1);
    const req = new EventEmitter();
    req.destroy = () => {}; req.write = () => {};
    req.end = () => setImmediate(() => {
      const res = new EventEmitter();
      res.statusCode = statusCode; res.headers = {};
      onResponse(res);
      res.emit('data', Buffer.from('x'));
      res.emit('end');
      req.emit('close');
    });
    return req;
  });
}

test('a status outside 200-599 rejects the fetch', async () => {
  const m = fakeRequest(999);
  try { await assert.rejects(() => safeFetch('http://93.184.216.34/'), /status/i); } finally { m.mock.restore(); }
});

test('a normal status still returns the response', async () => {
  const m = fakeRequest(200);
  try { assert.equal((await safeFetch('http://93.184.216.34/')).status, 200); } finally { m.mock.restore(); }
});
