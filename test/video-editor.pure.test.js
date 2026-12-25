// Video Editor — pure half: timeline validation, the ffmpeg render plan,
// and the harness classification of apps/video-editor. No DB: the store's
// validators and the plan builder are pure functions, and classifyCall is
// a pure read of src/harness/policy.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const store = await import('../src/video/store.js');
const render = await import('../src/video/render.js');
const P = await import('../src/harness/policy.js');

const GOOD = {
  tracks: [
    { type: 'video', clips: [
      { media_id: 11, start_ms: 0, in_ms: 1000, out_ms: 6000 },
      { media_id: 12, start_ms: 5000, in_ms: 0, out_ms: 4000 },
    ] },
    { type: 'text', clips: [
      { start_ms: 0, end_ms: 3000, text: 'We tore it off down to the deck', style: 'caption' },
      { start_ms: 7000, end_ms: 9000, text: 'Review link in bio', style: 'card' },
    ] },
    { type: 'audio', clips: [
      { media_id: 13, start_ms: 0, in_ms: 0, out_ms: 9000, gain_db: -18 },
    ] },
  ],
};

test('validateTimeline accepts the editor shape and computes the duration', () => {
  const out = store.validateTimeline(GOOD, { mediaIds: new Set([11, 12, 13]) });
  assert.equal(out.tracks.length, 3);
  assert.equal(store.timelineDurationMs(out), 9000);
});

test('validateTimeline refuses a clip whose out <= in', () => {
  const bad = structuredClone(GOOD);
  bad.tracks[0].clips[0].out_ms = 1000;
  assert.throws(() => store.validateTimeline(bad, { mediaIds: new Set([11, 12, 13]) }), /out_ms must be after in_ms/);
});

test('validateTimeline refuses media the project does not own', () => {
  const bad = structuredClone(GOOD);
  bad.tracks[0].clips[0].media_id = 999;
  assert.throws(() => store.validateTimeline(bad, { mediaIds: new Set([11, 12, 13]) }), /not media of this project/);
});

test('validateTimeline refuses unknown track types and text without words', () => {
  const bad = structuredClone(GOOD);
  bad.tracks.push({ type: 'sticker', clips: [] });
  assert.throws(() => store.validateTimeline(bad, { mediaIds: new Set([11, 12, 13]) }), /track type/);
  const bad2 = structuredClone(GOOD);
  bad2.tracks[1].clips[0].text = '  ';
  assert.throws(() => store.validateTimeline(bad2, { mediaIds: new Set([11, 12, 13]) }), /text clip needs text/);
});

test('validateTimeline refuses negative starts and a timeline with no video clips', () => {
  const bad = structuredClone(GOOD);
  bad.tracks[0].clips[0].start_ms = -5;
  assert.throws(() => store.validateTimeline(bad, { mediaIds: new Set([11, 12, 13]) }), /start_ms/);
  assert.throws(() => store.validateTimeline({ tracks: [{ type: 'text', clips: [{ start_ms: 0, end_ms: 1000, text: 'x' }] }] }, { mediaIds: new Set() }), /at least one video clip/);
});

test('aspect table: the three v1 aspects carry real dimensions', () => {
  assert.deepEqual(store.ASPECTS['16:9'], { w: 1280, h: 720 });
  assert.deepEqual(store.ASPECTS['9:16'], { w: 720, h: 1280 });
  assert.deepEqual(store.ASPECTS['1:1'], { w: 1080, h: 1080 });
});

test('buildRenderPlan trims, scales to the aspect, concatenates and burns captions', () => {
  const plan = render.buildRenderPlan({
    clips: [
      { path: '/media/a.mp4', in_ms: 1000, out_ms: 6000 },
      { path: '/media/b.mp4', in_ms: 0, out_ms: 4000 },
    ],
    texts: [{ start_ms: 0, end_ms: 3000, text: "It's a roof", style: 'caption' }],
    audios: [{ path: '/media/voice.mp3', in_ms: 0, out_ms: 9000, gain_db: -18 }],
    aspect: '9:16',
    outputPath: '/tmp/out.mp4',
    fontPath: '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  });
  const args = plan.args.join(' ');
  assert.match(args, /-i \/media\/a\.mp4/);
  assert.match(args, /-i \/media\/b\.mp4/);
  assert.match(args, /trim=start=1\.000:end=6\.000/);
  assert.match(args, /scale=720:1280/);
  assert.match(args, /concat=n=2:v=1:a=0/);
  assert.match(args, /drawtext=/);
  assert.match(args, /between\(t,0\.000,3\.000\)/);
  assert.equal(plan.args.at(-1), '/tmp/out.mp4');
  assert.equal(plan.durationMs, 9000);
});

test('buildRenderPlan without an audio track keeps the clip audio', () => {
  const plan = render.buildRenderPlan({
    clips: [{ path: '/media/a.mp4', in_ms: 0, out_ms: 2000 }],
    texts: [], audios: [], aspect: '16:9', outputPath: '/tmp/o.mp4', fontPath: null,
  });
  const args = plan.args.join(' ');
  assert.match(args, /concat=n=1:v=1:a=1/);
  assert.doesNotMatch(args, /drawtext=/);
  assert.equal(plan.durationMs, 2000);
});

test('classification: video-editor reads are Tier 0, writes Tier 2, nothing Tier 3', () => {
  for (const action of ['list_projects', 'get_project', 'list_media', 'get_render']) {
    assert.equal(P.classifyCall({ tool: 'apps/video-editor', action, run: true, args: {} }).tier, 0, `${action} read`);
    assert.equal(P.classifyCall({ tool: 'apps/video-editor', action, run: false, args: {} }).tier, 0, `${action} read (run=false)`);
  }
  for (const action of ['create_project', 'update_project', 'add_media', 'set_timeline', 'queue_render']) {
    const c = P.classifyCall({ tool: 'apps/video-editor', action, run: true, args: {} });
    assert.equal(c.tier, 2, `${action} write: got tier ${c.tier} (${c.reason})`);
    assert.equal(c.reversible, true);
    assert.equal(c.external_audience, false);
  }
});
