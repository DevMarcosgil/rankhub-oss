import { test } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { openapi } from '../src/api/openapi.js';
import { CHANNEL_IDS } from '../src/crm/phone/call-tracking.js';

const paths = () => openapi({tools:[], actions:[], jobs:{}, server:'https://example.invalid', version:'1'}).paths;
const input = op => op.requestBody.content['application/json'].schema;

test('spend holds default to an owner preview and require a reason for release', () => {
  const op = paths()['/api/v1/admin/spend-reconcile'].post;
  assert.match(op.description, /owner/i);
  assert.equal(input(op).properties.confirm.default, false);
  assert.equal(input(op).then.properties.reason.minLength, 8);
  assert.deepEqual(input(op).then.required, ['reason']);
  assert.ok(op.responses[403]);
});

test('call tracking and workspace metering follow separate switches and retain session restrictions', () => {
  const saved = {callTracking:config.crm.callTracking, packaging:config.harnessPackagingEnabled};
  const meter = '/api/v1/harness/activity';
  const report = '/api/v1/phone/lead-sources';
  const channel = '/api/v1/phone/number-channel';
  const link = '/api/v1/phone/call-job';
  try {
    config.crm.callTracking = false;
    config.harnessPackagingEnabled = true;
    const enabled = paths();
    assert.ok(enabled[meter].get);
    for (const path of [report, channel, link]) assert.equal(enabled[path], undefined);
    config.crm.callTracking = true;
    config.harnessPackagingEnabled = false;
    const calls = paths();
    assert.equal(calls[meter], undefined);
    assert.equal(calls[report].get.parameters.find(p => p.name === 'range').schema.default, '30d');
    for (const path of [channel, link]) {
      const op = calls[path].post;
      assert.deepEqual(op.security, [{browserSession:[]}]);
      assert.ok(input(op).required.includes('project'));
      assert.ok(op.responses[403]);
    }
    assert.deepEqual(input(calls[channel].post).properties.channel.enum, [...CHANNEL_IDS, '']);
    assert.ok(input(calls[link].post).properties.job_id.type.includes('null'));
  } finally {
    config.crm.callTracking = saved.callTracking;
    config.harnessPackagingEnabled = saved.packaging;
  }
});
