import test from 'node:test';
import assert from 'node:assert/strict';
import { createTwinProvider, presenterFor } from '../src/twin/provider.js';

const scope = { workspaceId: 4, projectId: 11, userId: 72 };
const presenter = { avatarId: 'verified', voiceId: 'approved', maxCents: 77, profileId: 31 };
const env = { AI_TWIN_RENDER: '1', HEYGEN_API_KEY: 'example', ELEVENLABS_API_KEY: 'fixture',
  AI_TWIN_PRESENTERS: JSON.stringify({ '4:11:72': { owner: presenter } }) };
test('verified provider pair is bound to a specific project, owner, consent and positive cost ceiling', () => {
  assert.deepEqual(presenterFor(scope, 'owner', 31, env), presenter);
  for (const next of [{ userId: 1 }, { projectId: 2 }, { workspaceId: 9 }]) {
    assert.equal(presenterFor({ ...scope, ...next }, 'owner', 31, env), null);
  }
  assert.equal(presenterFor(scope, 'owner', 32, env), null);
  assert.equal(presenterFor(scope, 'mascot', null, env), null);
  assert.equal(presenterFor(scope, 'owner', 31, { ...env, AI_TWIN_RENDER: '0' }), null);
  assert.equal(presenterFor(scope, 'owner', 31, { ...env, AI_TWIN_PRESENTERS: 'invalid' }), null);
  assert.equal(presenterFor(scope, 'owner', 31, { ...env, AI_TWIN_PRESENTERS: env.AI_TWIN_PRESENTERS.replace('77', '0') }), null);
});
test('two scoped renders, fixed endpoints, no secret forwarded to the media CDN, no untrusted URL', async () => {
  const requests = [];
  const transport = async (url, options) => {
    requests.push({ url, options });
    assert.equal(options.redirect, 'error');
    if (url.startsWith('https://api.elevenlabs.io/')) {
      assert.equal(options.headers['xi-api-key'], 'fixture');
      assert.equal(options.headers['x-api-key'], undefined);
      return new Response('ID3test', { headers: { 'content-type': 'audio/mpeg' } });
    }
    if (url.startsWith('https://upload.heygen.com/')) return Response.json({ data: { id: 'sound' } });
    if (url.endsWith('/generate')) {
      const payload = JSON.parse(options.body);
      assert.equal(payload.video_inputs[0].voice.audio_asset_id, 'sound');
      assert.equal(payload.video_inputs[0].character.avatar_id, 'verified');
      return Response.json({ data: { video_id: 'render' + requests.length } });
    }
    if (url.includes('video_status')) return Response.json({ data: { status: 'completed', video_url: 'https://resource.heygen.ai/test.mp4', thumbnail_url: 'http://localhost/untrusted' } });
    assert.equal(options.headers, undefined);
    assert.equal(url, 'https://resource.heygen.ai/test.mp4');
    return new Response('media');
  };
  const provider = createTwinProvider(env, transport);
  const videos = await provider.submit(presenter, { script: 'Full script', short_script: 'Short' });
  assert.deepEqual(videos, { movie: 'render3', short: 'render6' });
  assert.equal(requests.length, 6);
  await assert.rejects(() => provider.collect(videos), /media/i);
  assert.equal(requests.some(x => x.url.includes('localhost')), false);
});
test('an owner identity cannot be reused under another enrollment or mascot', () => {
  for (const pair of [{ ...presenter, avatarId: 'different' }, { ...presenter, voiceId: 'different' }]) {
    for (const collision of [{ owner: pair }, { mascot: pair }]) {
      const changed = { ...env, AI_TWIN_PRESENTERS: JSON.stringify({ '4:11:72': { owner: presenter }, '4:12:72': collision }) };
      assert.equal(presenterFor(scope, 'owner', 31, changed), null);
      assert.equal(presenterFor({ ...scope, projectId: 12 }, Object.keys(collision)[0], 31, changed), null);
    }
  }
});
test('withdrawal during synthesis or collection blocks the very next network request', async () => {
  let calls = 0;
  const check = async () => { if (calls) throw Error('Revoked'); };
  const provider = createTwinProvider(env, async url => {
    calls++;
    if (url.includes('video_status')) return Response.json({ data: { status: 'processing' } });
    return new Response('ID3voice', { headers: { 'content-type': 'audio/mpeg' } });
  });
  await assert.rejects(provider.submit(presenter, { script: 'Hi', short_script: 'Hey' }, check), /Revoked/);
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(provider.collect({ movie: 'one', short: 'two' }, check), /Revoked/);
  assert.equal(calls, 1);
});
