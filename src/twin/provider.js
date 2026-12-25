// Only provider-verified, operator-bound presenters are eligible for paid work.
// Browser input never chooses IDs, keys, arbitrary URLs or provider price limits.
import { safeFetch } from '../util/safe-fetch.js';

const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);

export function presenterFor(scope, kind, profileId, env = process.env) {
  if (env.AI_TWIN_RENDER !== '1' || !env.HEYGEN_API_KEY || !env.ELEVENLABS_API_KEY) return null;
  if (!['mascot', 'owner'].includes(kind)) return null;
  let registry;
  try { registry = JSON.parse(env.AI_TWIN_PRESENTERS); } catch { return null; }
  const entry = registry?.[[scope.workspaceId, scope.projectId, scope.userId].join(':')]?.[kind];
  if (!entry || !validId(entry.avatarId) || !validId(entry.voiceId) ||
      !Number.isSafeInteger(entry.maxCents) || entry.maxCents <= 0 || entry.maxCents > 100000) return null;
  if (kind === 'owner' && (!profileId || entry.profileId !== profileId)) return null;
  // Owner likenesses must never be reachable through a shared mascot or a
  // different enrollment. Shared non-personal mascots remain valid.
  if (kind === 'mascot' && (profileId != null || entry.profileId != null)) return null;
  for (const record of Object.values(registry)) {
    for (const type of ['owner', 'mascot']) {
      const other = record?.[type];
      if (!other || other === entry || (kind === 'mascot' && type === 'mascot')) continue;
      if (entry.avatarId === other.avatarId || entry.voiceId === other.voiceId) return null;
    }
  }
  return entry;
}

export function createTwinProvider(env = process.env, http = safeFetch) {
  const send = async (url, options, authorize) => {
    await authorize();
    const response = await http(url, { timeoutMs: 30000, maxBytes: 1024 * 1024, ...options, redirect: 'error' });
    if (!response.ok) throw new Error('Provider request failed.');
    return response;
  };
  const heygen = async (url, authorize, options = {}) => {
    const response = await send(url, { ...options, headers: { 'x-api-key': env.HEYGEN_API_KEY, ...options.headers } }, authorize);
    const { data, error } = await response.json();
    if (error || !data) throw new Error('Provider returned an invalid result.');
    return data;
  };
  async function video(presenter, text, dimension, authorize) {
    const audio = await send('https://api.elevenlabs.io/v1/text-to-speech/' + presenter.voiceId, {
      method: 'POST', headers: { 'xi-api-key': env.ELEVENLABS_API_KEY, 'content-type': 'application/json', accept: 'audio/mpeg' },
      body: JSON.stringify({ text, model_id: 'eleven_multilingual_v2' }), maxBytes: 6 * 1024 * 1024,
    }, authorize);
    if (!audio.headers.get('content-type')?.startsWith('audio/mpeg')) throw new Error('Missing voice audio.');
    const asset = await heygen('https://upload.heygen.com/v1/asset', authorize, {
      method: 'POST', headers: { 'content-type': 'audio/mpeg' }, body: Buffer.from(await audio.arrayBuffer()),
    });
    if (!validId(asset.id)) throw new Error('Missing audio asset.');
    const movie = await heygen('https://api.heygen.com/v2/video/generate', authorize, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dimension, video_inputs: [{
        character: { type: 'avatar', avatar_id: presenter.avatarId, avatar_style: 'normal' },
        voice: { type: 'audio', audio_asset_id: asset.id },
      }] }),
    });
    if (!validId(movie.video_id)) throw new Error('Missing video reference.');
    return movie.video_id;
  }
  async function media(value, maxBytes, authorize) {
    if (typeof value !== 'string' || !value.startsWith('https://')) throw new Error('Missing or unsafe media.');
    const url = new URL(value);
    if (!/(^|\.)heygen\.(com|ai)$/.test(url.hostname) || url.port || url.username || url.password) throw new Error('Untrusted media host.');
    return Buffer.from(await (await send(value, { maxBytes }, authorize)).arrayBuffer());
  }
  return {
    async submit(presenter, film, authorize = () => {}) {
      // Deliberately sequential, no automatic retry of a potentially billable call.
      const movie = await video(presenter, film.script, { width: 1280, height: 720 }, authorize);
      const short = await video(presenter, film.short_script, { width: 720, height: 1280 }, authorize);
      return { movie, short };
    },
    async collect(refs, authorize = () => {}) {
      const status = id => heygen('https://api.heygen.com/v1/video_status.get?video_id=' + encodeURIComponent(id), authorize);
      const [movie, short] = [await status(refs.movie), await status(refs.short)];
      if ([movie, short].some(v => v.status === 'failed')) return { failed: true };
      if ([movie, short].some(v => v.status !== 'completed')) return null;
      return {
        movie: await media(movie.video_url, 16 * 1024 * 1024, authorize),
        short: await media(short.video_url, 10 * 1024 * 1024, authorize),
        poster: await media(movie.thumbnail_url, 2 * 1024 * 1024, authorize),
      };
    },
  };
}
