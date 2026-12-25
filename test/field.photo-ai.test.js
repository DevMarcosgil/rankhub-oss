// test/field.photo-ai.test.js — photo AI + recap email against an injected fake store and fake Claude client.
// No database, no network, no real API call.
import { after, test } from 'node:test';
import { closePool } from '../src/db.js';
after(closePool);
import assert from 'node:assert/strict';
import * as ai from '../src/field/photo-ai.js';
import * as recap from '../src/field/photo-recap-email.js';
import { createClient, asNeeds } from '../src/field/photo-ai-client.js';
import { ClaudeError } from '../src/integrations/claude.js';

const scope = { workspaceId: 1, projectId: 2, userId: 3 };
const mkPhoto = (id, o = {}) => ({ id: String(id), job_id: '26-79', stage: 'before', taken_at: '2026-10-03T14:00:00Z', caption: `caption ${id}`, revision: 1, ...o });

function fakeStore(photos = []) {
  const calls = { updatePhoto: [], createReport: [], tagPhotos: [], readThumb: [], listPhotos: [] };
  return {
    calls,
    async listPhotos(s, o) { calls.listPhotos.push(o); return { items: photos, next: null }; },
    async readPhoto(s, id) { return photos.find((p) => p.id === String(id)) || null; },
    async readThumb(s, id) { calls.readThumb.push(id); return { buffer: Buffer.from(`thumb-${id}`), mime: 'image/jpeg' }; },
    async updatePhoto(s, o) { calls.updatePhoto.push(o); return { ...o }; },
    async createReport(s, o) { calls.createReport.push(o); return { id: 'r1', ...o }; },
    async tagPhotos(s, o) { calls.tagPhotos.push(o); return { ok: true }; },
    async photoCounts() { return [{ day: '2026-10-03', user: 'Marcos', photos: 4, videos: 1, comments: 2 }]; },
    async jobsWithoutRecentPhotos() { return [{ job_id: '26-80', job_code: '26-80', customer: 'Russ' }]; },
  };
}

// Fake Claude: returns scripted replies in order and records every request.
function fakeClient(replies) {
  const requests = [];
  const queue = [...replies];
  return {
    requests,
    async messages(req) {
      requests.push(JSON.parse(JSON.stringify(req)));
      const r = queue.shift();
      if (r instanceof Error) throw r;
      const content = typeof r === 'string' ? [{ type: 'text', text: r }] : r;
      return { content, text: content.filter((b) => b.type === 'text').map((b) => b.text).join('\n'), usage: { input: 100, output: 20 }, model: 'claude-fable-5-1', stopReason: 'end_turn' };
    },
  };
}
const promptText = (req) => req.messages.flatMap((m) => (typeof m.content === 'string' ? [m.content] : m.content.map((b) => b.text || ''))).join('\n');

test('captionPhoto sends the thumb, stores the caption as ai-sourced', async () => {
  const store = fakeStore([mkPhoto(7, { caption: 'old gutter' })]);
  const client = fakeClient(['"Ridge cap lifted near the north valley."']);
  const out = await ai.captionPhoto(scope, { photo_id: 7, deps: { store, client } });
  assert.equal(out.caption, 'Ridge cap lifted near the north valley.');
  assert.deepEqual(store.calls.updatePhoto, [{ id: '7', revision: 1, caption: out.caption, caption_source: 'ai' }]);
  const req = client.requests[0];
  assert.match(promptText(req), /Photo 7/);
  assert.match(promptText(req), /old gutter/);
  assert.ok(req.messages[0].content.some((b) => b.type === 'image' && b.source.data === Buffer.from('thumb-7').toString('base64')), 'thumb is attached');
  assert.deepEqual(store.calls.readThumb, ['7']);
});

test('summarizePhotos caps at 50 (MUST-FAIL fixture: 51 ids)', async () => {
  const photos = Array.from({ length: 51 }, (_, i) => mkPhoto(i + 1));
  const store = fakeStore(photos);
  const client = fakeClient(['x']);
  await assert.rejects(() => ai.summarizePhotos(scope, { photo_ids: photos.map((p) => p.id), deps: { store, client } }), (e) => e.code === 'too_many_photos');
  assert.equal(client.requests.length, 0, 'no AI call is made for 51 photos');
  const ok = await ai.summarizePhotos(scope, { photo_ids: photos.slice(0, 50).map((p) => p.id), deps: { store, client: fakeClient(['Overview.']) } });
  assert.equal(ok.summary_md, 'Overview.');
});

test('summarizePhotos prompt carries ids and captions', async () => {
  const store = fakeStore([mkPhoto(1, { caption: 'torn shingles' }), mkPhoto(2, { caption: 'new underlayment' })]);
  const client = fakeClient(['Summary [photo:1]']);
  await ai.summarizePhotos(scope, { photo_ids: ['1', '2'], deps: { store, client } });
  const t = promptText(client.requests[0]);
  assert.match(t, /Photo 1/); assert.match(t, /torn shingles/); assert.match(t, /Photo 2/); assert.match(t, /new underlayment/);
});

test('dailyLog writes a daily_log report with usage and photo ids', async () => {
  const store = fakeStore([mkPhoto(1), mkPhoto(2, { stage: 'after' })]);
  const client = fakeClient(['## Work done\nTear-off.\n## Next steps\nDry-in.\n## To-dos\n- [ ] order drip edge']);
  const row = await ai.dailyLog(scope, { job_id: '26-79', for_date: '2026-10-03', deps: { store, client } });
  assert.equal(row.kind, 'daily_log');
  assert.equal(store.calls.createReport.length, 1);
  const w = store.calls.createReport[0];
  assert.equal(w.job_id, '26-79'); assert.equal(w.for_date, '2026-10-03'); assert.deepEqual(w.photo_ids, ['1', '2']);
  assert.match(w.body_md, /Work done/); assert.equal(w.ai_model, 'claude-fable-5-1'); assert.equal(w.ai_input_tokens, 100); assert.equal(w.ai_output_tokens, 20);
  assert.deepEqual(store.calls.listPhotos[0], { job_id: '26-79', from: '2026-10-03', to: '2026-10-03', limit: 50 });
  assert.match(promptText(client.requests[0]), /caption 1/);
});

test('dailyLog with no photos fails and never calls the model', async () => {
  const client = fakeClient(['x']);
  await assert.rejects(() => ai.dailyLog(scope, { job_id: '26-79', for_date: '2026-10-03', deps: { store: fakeStore([]), client } }), (e) => e.code === 'no_photos');
  assert.equal(client.requests.length, 0);
});

test('progressRecap writes a progress_recap with a day-by-day timeline', async () => {
  const store = fakeStore([mkPhoto(1, { taken_at: '2026-10-01T12:00:00Z' }), mkPhoto(2, { taken_at: '2026-10-03T12:00:00Z', stage: 'after' }), mkPhoto(3, { taken_at: '2026-10-03T13:00:00Z', stage: 'after' })]);
  const client = fakeClient(['Started with a worn roof; now finished.']);
  const row = await ai.progressRecap(scope, { job_id: '26-79', from: '2026-10-01', to: '2026-10-03', deps: { store, client } });
  assert.equal(row.kind, 'progress_recap');
  assert.match(row.body_md, /\*\*2026-10-01\*\*: 1 photo/);
  assert.match(row.body_md, /\*\*2026-10-03\*\*: 2 photos/);
  assert.match(row.body_md, /Started with a worn roof/);
  assert.deepEqual(row.photo_ids, ['1', '2', '3']);
});

test('walkthroughNote attaches photos to the nearest transcript segment', async () => {
  const t0 = Date.parse('2026-10-03T14:00:00Z');
  const store = fakeStore([mkPhoto(1, { taken_at: new Date(t0 + 5000).toISOString() }), mkPhoto(2, { taken_at: new Date(t0 + 62000).toISOString() })]);
  const client = fakeClient(['## Roof\nShingles worn. [photo:1]\n## Gutters\nSagging. [photo:2]']);
  const row = await ai.walkthroughNote(scope, { job_id: '26-79', photo_ids: ['1', '2'], transcript: [{ at: t0, text: 'Roof shingles are worn.' }, { at: t0 + 60000, text: 'Gutters are sagging.' }], deps: { store, client } });
  assert.equal(row.kind, 'walkthrough');
  const t = promptText(client.requests[0]);
  assert.match(t, /Segment 1: Roof shingles are worn\.\nPhotos for this segment: 1\b/);
  assert.match(t, /Segment 2: Gutters are sagging\.\nPhotos for this segment: 2\b/);
  assert.deepEqual(row.photo_ids, ['1', '2']);
});

test('assistantAnswer executes tag_photos against the store and cites only ids it read', async () => {
  const store = fakeStore([mkPhoto(1), mkPhoto(2)]);
  const client = fakeClient([
    [{ type: 'tool_use', id: 'tu1', name: 'tag_photos', input: { photo_ids: ['1', '2'], tag_ids: ['9'] } }],
    'Tagged both [photo:1] [photo:2]. Also [photo:999] was never read.',
  ]);
  const out = await ai.assistantAnswer(scope, { question: 'tag these as Damage', deps: { store, client } });
  assert.deepEqual(store.calls.tagPhotos, [{ ids: ['1', '2'], tag_ids: ['9'], remove: false }]);
  assert.deepEqual(out.citations.map((c) => c.photo_id), ['1', '2']);
  assert.equal(out.citations[0].href, '/field/photo?id=1');
  const second = client.requests[1].messages.at(-1).content[0];
  assert.equal(second.type, 'tool_result'); assert.equal(second.tool_use_id, 'tu1');
  assert.deepEqual(client.requests[0].tools.map((t) => t.name).sort(), ['create_daily_log', 'jobs_without_recent_photos', 'list_photos', 'tag_photos']);
});

test('assistantAnswer refuses a send_sms tool call and touches nothing', async () => {
  const store = fakeStore([mkPhoto(1)]);
  const client = fakeClient([
    [{ type: 'tool_use', id: 'tu1', name: 'send_sms', input: { to: '+1859', body: 'hi' } }],
    'I cannot send messages from here.',
  ]);
  const out = await ai.assistantAnswer(scope, { question: 'text the customer these photos', deps: { store, client } });
  assert.deepEqual(out.refused, ['send_sms']);
  const r = client.requests[1].messages.at(-1).content[0];
  assert.equal(r.is_error, true); assert.match(r.content, /Refused/);
  assert.equal(store.calls.tagPhotos.length + store.calls.createReport.length + store.calls.updatePhoto.length, 0);
});

test('assistantAnswer create_daily_log tool writes a report', async () => {
  const store = fakeStore([mkPhoto(1)]);
  const client = fakeClient([
    [{ type: 'tool_use', id: 'a', name: 'create_daily_log', input: { job_id: '26-79', for_date: '2026-10-03' } }],
    '## Work done\nx',
    'Draft log created for [job:26-79].',
  ]);
  const out = await ai.assistantAnswer(scope, { question: 'make a daily log for 26-79', deps: { store, client } });
  assert.equal(store.calls.createReport[0].kind, 'daily_log');
  assert.deepEqual(out.citations, [{ job_id: '26-79', href: '/field/photos?job=26-79' }]);
});

test('jobs_without_recent_photos tool returns the store rows', async () => {
  const store = fakeStore([]);
  const { handlers } = ai.assistantTools({ store, client: fakeClient([]) });
  const r = await handlers.jobs_without_recent_photos(scope, { days: 14 });
  assert.equal(r.result.jobs[0].job_id, '26-80');
});

test('translate returns the model text and validates the language', async () => {
  const client = fakeClient(['El techo está listo.']);
  const out = await ai.translate(scope, { text: 'The roof is done.', to: 'es', deps: { client, store: fakeStore() } });
  assert.equal(out.text, 'El techo está listo.');
  assert.match(client.requests[0].system, /Spanish/);
  await assert.rejects(() => ai.translate(scope, { text: 'x', to: 'fr', deps: { client, store: fakeStore() } }), (e) => e.code === 'bad_request');
});

test('a missing key or prices returns the honest needs state and writes nothing', async () => {
  const store = fakeStore([mkPhoto(1)]);
  for (const code of ['needs_credentials', 'pricing_required']) {
    const client = fakeClient([new ClaudeError('nope', { code })]);
    const out = await ai.dailyLog(scope, { job_id: '26-79', for_date: '2026-10-03', deps: { store, client } });
    assert.equal(out.state, 'needs'); assert.equal(out.code, code); assert.ok(out.needs.envVar !== undefined);
  }
  assert.equal(store.calls.createReport.length, 0);
  assert.equal(asNeeds(new ClaudeError('x', { code: 500 })), null);
});

test('default client reports needs_credentials when ANTHROPIC_API_KEY is absent', async (t) => {
  const { isConfigured } = await import('../src/integrations/claude.js');
  if (isConfigured()) return t.skip('ANTHROPIC_API_KEY is set in this environment');
  await assert.rejects(() => createClient().messages({ messages: [{ role: 'user', content: 'x' }] }), (e) => e.code === 'needs_credentials');
});

// ---- recap email ----
test('buildRecap summarizes yesterday: counts, stale jobs, photos grouped by job, escaped html', async () => {
  const store = fakeStore([mkPhoto(1, { caption: '<b>bad</b>' }), mkPhoto(2, { job_id: '26-81' })]);
  const r = await recap.buildRecap(scope, { date: '2026-10-04', deps: { store, mailer: {}, baseUrl: 'https://x.test' } });
  assert.equal(r.day, '2026-10-03');
  assert.match(r.subject, /2026-10-03: 4 photos, 1 video, 1 job without photos/);
  assert.match(r.text, /26-80 \(Russ\)/); assert.match(r.text, /26-79 \(1\)/); assert.match(r.text, /26-81 \(1\)/);
  assert.match(r.html, /&lt;b&gt;bad&lt;\/b&gt;/); assert.ok(!r.html.includes('<b>bad</b>'));
  assert.match(r.html, /https:\/\/x\.test\/field\/photo\?id=1/);
  assert.deepEqual(store.calls.listPhotos[0], { from: '2026-10-03', to: '2026-10-03', limit: 200 });
});

test('sendRecap sends through the mailer, and reports needs when SMTP is off', async () => {
  const store = fakeStore([mkPhoto(1)]);
  const sent = [];
  const mailer = { isConfigured: () => true, sendMail: async (m) => { sent.push(m); return { sent: true }; } };
  const out = await recap.sendRecap(scope, { date: '2026-10-04', to: 'a@x.com, bad, b@y.com', deps: { store, mailer } });
  assert.equal(out.sent, true); assert.deepEqual(sent[0].to, ['a@x.com', 'b@y.com']); assert.match(sent[0].subject, /Photo recap/);
  const off = await recap.sendRecap(scope, { date: '2026-10-04', to: 'a@x.com', deps: { store, mailer: { isConfigured: () => false, needs: () => ({ what: 'smtp' }) } } });
  assert.equal(off.sent, false); assert.equal(off.state, 'needs');
  assert.equal((await recap.sendRecap(scope, { date: '2026-10-04', to: '', deps: { store, mailer } })).skipped, 'no_recipients');
});

test('enqueueRecapDaily waits until 06:30 Eastern', async () => {
  const early = await recap.enqueueRecapDaily({ now: new Date('2026-10-04T09:00:00Z') }); // 05:00 EDT
  assert.equal(early.waiting, true);
  assert.equal(recap.addDays('2026-10-31', 1), '2026-11-01');
});

test('progressRecap notes truncation when more than 50 photos exist', async () => {
  const store = fakeStore([mkPhoto(1)]);
  const orig = store.listPhotos; store.listPhotos = async (s, o) => ({ ...(await orig(s, o)), next: 'cur' });
  const row = await ai.progressRecap(scope, { job_id: '26-79', from: '2026-10-01', to: '2026-10-03', deps: { store, client: fakeClient(['ok']) } });
  assert.match(row.body_md, /newest 1 photos only/);
});

test('assistant create_daily_log returns a clean needs tool result', async () => {
  const store = fakeStore([mkPhoto(1)]);
  const client = fakeClient([
    [{ type: 'tool_use', id: 'a', name: 'create_daily_log', input: { job_id: '26-79', for_date: '2026-10-03' } }],
    new ClaudeError('Set prices', { code: 'pricing_required' }),
    'Cannot draft the log yet: prices are not set.',
  ]);
  const out = await ai.assistantAnswer(scope, { question: 'log', deps: { store, client } });
  const r = client.requests[2].messages.at(-1).content[0];
  assert.ok(!r.is_error); assert.equal(JSON.parse(r.content).state, 'needs');
  assert.match(out.answer_md, /prices/);
});

test('enqueueRecapDaily guard: one query per date; a throwing query logs and returns {error}', async () => {
  const now = new Date('2026-10-04T15:00:00Z');
  const sqls = []; const queued = [];
  // repair-05 (2026-10-07): project 5 opted in from the Feed page (settings.field.recap_email, the shape setRecap writes);
  // project 6 carries the legacy flat key; project 7 opted out (empty nested list) and must be skipped.
  const rows = [
    { id: 5, workspace_id: 1, settings: { field: { recap_email: ['feed@x.com'] } } },
    { id: 6, workspace_id: 1, settings: { 'field.recap_email': 'a@x.com' } },
    { id: 7, workspace_id: 1, settings: JSON.stringify({ field: { recap_email: [] } }) },
  ];
  const deps = { q: async (sql) => { sqls.push(sql); return rows; }, one: async () => null, enqueue: async (...a) => { queued.push(a); } };
  recap.resetRecapGuard();
  const first = await recap.enqueueRecapDaily({ now, deps });
  const second = await recap.enqueueRecapDaily({ now, deps });
  assert.equal(first.enqueued, 2); assert.equal(first.skipped, 1); assert.equal(second.already, true);
  assert.equal(sqls.length, 1); assert.equal(queued.length, 2);
  assert.match(sqls[0], /JSON_EXTRACT\(settings, '\$\.field\.recap_email'\) IS NOT NULL/);
  assert.match(sqls[0], /JSON_EXTRACT\(settings, '\$\."field\.recap_email"'\) IS NOT NULL/);
  assert.deepEqual(recap.recapRecipientsOf(rows[0].settings), ['feed@x.com']);
  assert.equal(recap.recapRecipientsOf(rows[1].settings), 'a@x.com');
  recap.resetRecapGuard();
  const logs = [];
  const bad = await recap.enqueueRecapDaily({ now, log: (l, m) => logs.push([l, m]), deps: { ...deps, q: async () => { throw new Error('db down'); } } });
  assert.equal(bad.error, 'db down'); assert.equal(logs[0][0], 'warn');
  recap.resetRecapGuard();
});

// ---- integration 2026-10-04: lane 4 "Copy text" -> extractText ----
test('extractText transcribes from the thumb, writes nothing, and maps NO TEXT to found=false', async () => {
  const store = fakeStore([mkPhoto(9)]);
  const client = fakeClient(['GAF Timberline HDZ\nLot 2231', 'NO TEXT']);
  const out = await ai.extractText(scope, { photo_id: 9, deps: { store, client } });
  assert.equal(out.text, 'GAF Timberline HDZ\nLot 2231');
  assert.equal(out.found, true);
  assert.ok(client.requests[0].messages[0].content.some((b) => b.type === 'image'), 'the thumb is attached');
  assert.deepEqual(store.calls.updatePhoto, [], 'nothing is written');
  const none = await ai.extractText(scope, { photo_id: 9, deps: { store, client } });
  assert.equal(none.found, false);
  assert.equal(none.text, '');
});

test('extractText and aiReadiness return the honest needs state without a key', async () => {
  const store = fakeStore([mkPhoto(9)]);
  const client = fakeClient([new ClaudeError('Claude is not configured (ANTHROPIC_API_KEY).', { code: 'needs_credentials' })]);
  const out = await ai.extractText(scope, { photo_id: 9, deps: { store, client } });
  assert.equal(out.state, 'needs');
  assert.equal(out.needs.envVar, 'ANTHROPIC_API_KEY');
  const saved = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    const { config } = await import('../src/config.js');
    if (!config.anthropicKey) assert.equal(ai.aiReadiness().state, 'needs');
  } finally { if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved; }
});
