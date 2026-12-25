// test/crm.qr-app.pure.test.js — app store QR routing (W5.5 D-A4-086): which address a scan goes to, by device.
// Pure: no database. The counted click through the database is in test/crm.qr-app.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { storeFor, APP_QR_KIND } from '../src/crm/qr-app.js';

const both = { target_url: 'https://example.com/get', ios_url: 'https://apps.apple.com/app/id1', android_url: 'https://play.google.com/store/apps/details?id=x' };
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const IPAD = 'Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Mobile Safari/537.36';
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36';

test('iPhone and iPad go to the App Store address', () => {
  assert.equal(storeFor(both, IPHONE), both.ios_url);
  assert.equal(storeFor(both, IPAD), both.ios_url);
});

test('Android goes to the Google Play address', () => {
  assert.equal(storeFor(both, ANDROID), both.android_url);
});

test('any other device, or no user agent, gets the fallback address', () => {
  assert.equal(storeFor(both, WINDOWS), both.target_url);
  assert.equal(storeFor(both, ''), both.target_url);
  assert.equal(storeFor(both), both.target_url);
});

test('a missing store address falls back to the destination for that phone', () => {
  const onlyAndroid = { target_url: 'https://example.com/get', ios_url: null, android_url: both.android_url };
  assert.equal(storeFor(onlyAndroid, IPHONE), onlyAndroid.target_url);
  assert.equal(storeFor(onlyAndroid, ANDROID), onlyAndroid.android_url);
  const plain = { target_url: 'https://example.com/page', ios_url: null, android_url: null };
  assert.equal(storeFor(plain, IPHONE), plain.target_url, 'a normal link is unchanged');
});

test('the QR kind is app', () => {
  assert.equal(APP_QR_KIND, 'app');
});
