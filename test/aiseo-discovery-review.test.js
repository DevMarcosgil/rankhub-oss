import { test } from 'node:test';
import assert from 'node:assert/strict';
import ejs from 'ejs';
import { identity as tr } from '../src/i18n.js';
import { reviewDiscoverySurfaces, DISCOVERY_FIELDS, DISCOVERY_SURFACES, VOICE_ASSISTANTS, VOICE_QUESTIONS } from '../src/seo/aiseo-discovery-review.js';

const project = { id: 4, name: 'Example Roofing', domain: 'example.com' };
const context = { quarter: '2026-Q4', market: 'Richmond, KY', voiceDate: '2026-11-30', voiceDevices: 'iPhone / Echo / Android', voiceEvidence: 'Field observation log' };

test('voice panel keeps each assistant separate and treats untested and unavailable as unknown', () => {
  const result = reviewDiscoverySurfaces({
    ...context, voice_0_prompt: 'Who repairs roof leaks here?', voice_0_siri: 'Example Roofing',
    voice_0_alexa: 'none', voice_0_google: 'unavailable',
    voice_9_prompt: 'Who repairs a flat roof?', voice_9_siri: 'Another Roofer',
  }, project);
  assert.equal(result.errors.length, 0);
  assert.deepEqual(result.voice.summary.map(x => [x.checked, x.namedProject, x.unavailable, x.pending]), [[2, 1, 0, 8], [1, 0, 0, 9], [0, 0, 1, 10]]);
  assert.equal(result.voice.rows[1].position, 10);
  assert.equal(JSON.parse(result.copyJson).voice.rows[0].prompt, 'Who repairs roof leaks here?');
});

test('dated observations require real evidence and YouTube search rank retains missing positions honestly', () => {
  const result = reviewDiscoverySurfaces({
    ...context,
    surfaceLog: 'Brave Search\tconfirmed\t2026-11-29\tProject page appeared in web results\tPublic result capture',
    youtubeContext: 'Project channel in signed-out search',
    youtubeLog: '2026-11-30\troof repair Richmond\t2\tSearch results capture\n2026-11-30\tflat roof repair\tnot-seen\tFirst 20 results reviewed',
  }, project);
  assert.equal(result.errors.length, 0);
  assert.equal(result.surfaceFindings[0].surface, 'Brave Search');
  assert.deepEqual(result.youtubeRows.map(x => [x.rank, x.status]), [[2, 'ranked'], [null, 'not-seen']]);
  assert.ok(DISCOVERY_FIELDS.voice_9_google);
  const bad = reviewDiscoverySurfaces({ ...context, voiceDate: '2026-11-31', voice_0_prompt: 'A voice prompt', voice_0_siri: 'none', surfaceLog: 'Brave Search\tgap\t2026-07-01\tMissing\tProof' }, project);
  assert.equal(bad.voice.rows.length, 0);
  assert.equal(bad.surfaceFindings.length, 0);
  assert.equal(bad.errors.length, 2);
});

test('discovery form exposes all questions and keeps submitted answer text escaped', async () => {
  const fields = { ...context, voice_0_prompt: 'Who repairs this <roof>?', voice_0_siri: 'Example Roofing' };
  const template = 'views/partials/aiseo-discovery-review.ejs';
  const form = await ejs.renderFile(template, {
    tr,
    phase: 'fields', fields, discoverySurfaces: DISCOVERY_SURFACES, voiceAssistants: VOICE_ASSISTANTS, voiceQuestions: VOICE_QUESTIONS,
  });
  assert.match(form, /name="voice_9_google"/u);
  assert.match(form, /Apple Business Connect/u);
  const html = await ejs.renderFile(template, { tr, phase: 'result', result: reviewDiscoverySurfaces(fields, project) });
  assert.match(html, /Copy the observations/u);
  assert.match(html, /Who repairs this &lt;roof&gt;\?/u);
  assert.doesNotMatch(html, /<roof>/u);
});
