import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  verifyTwilioSignature,
  validateE164PhoneNumber,
  escapeTwimlText,
  assertSafeTwimlActionUrl,
  checkSmsDispatchPolicy,
} from '../src/security/telephony-and-sms-guard.js';

test('Wave 17: verifies Twilio HMAC-SHA1 signature and fails closed on spoofed/missing inputs', () => {
  const authToken = 'test-twilio-token-12345';
  const canonicalUrl = 'https://ops.example.com/hooks/phone/sms/tok123';
  const params = { From: '+18595550100', Body: 'Hello' };
  const sigData = canonicalUrl + 'BodyHelloFrom+18595550100';
  const validSig = crypto.createHmac('sha1', authToken).update(sigData, 'utf8').digest('base64');

  assert.equal(verifyTwilioSignature({ authToken, canonicalUrl, params, signature: validSig }).ok, true);
  assert.equal(verifyTwilioSignature({ authToken: '', canonicalUrl, params, signature: validSig }).ok, false);
  assert.equal(verifyTwilioSignature({ authToken, canonicalUrl: 'http://ops.example.com/hooks/phone', params, signature: validSig }).ok, false);
  assert.equal(verifyTwilioSignature({ authToken, canonicalUrl, params: { ...params, Body: 'Tampered' }, signature: validSig }).ok, false);
});

test('Wave 17: blocks international SMS pumping, premium 900/976 numbers, TwiML XML injection, and TCPA opt-outs', () => {
  assert.equal(validateE164PhoneNumber('+18595550199').ok, true);
  assert.equal(validateE164PhoneNumber('+19005550199').ok, false);
  assert.equal(validateE164PhoneNumber('+252615550199').ok, false);

  const escaped = escapeTwimlText('Hi </Say><Dial>+19005550199</Dial>');
  assert.equal(escaped.includes('</Say>'), false);
  assert.ok(escaped.includes('&lt;/Say&gt;'));

  assert.equal(assertSafeTwimlActionUrl('https://ops.example.com/hooks/phone/voice').ok, true);
  assert.equal(assertSafeTwimlActionUrl('https://evil.example/twiml.xml').ok, false);

  assert.equal(checkSmsDispatchPolicy({ to: '+18595550199', optOutNumbers: ['+18595550199'], workspaceSentToday: 1 }).allowed, false);
  assert.equal(checkSmsDispatchPolicy({ to: '+18595550199', optOutNumbers: [], workspaceSentToday: 500, dailyCap: 500 }).allowed, false);
  assert.equal(checkSmsDispatchPolicy({ to: '+18595550199', optOutNumbers: [], workspaceSentToday: 10, dailyCap: 500 }).allowed, true);
});
