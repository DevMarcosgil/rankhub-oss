// test/field.photo-ai-runs.test.js — the Photo AI buttons (r6 photoai, 2026-10-05) through the real app: the Photo AI
// page (Summarize, Daily log, Progress recap, Walkthrough note, Translate) and the photo page (Caption (AI), Translate
// caption). The Anthropic API is a stub on globalThis.fetch (no network, no key, no spend); the spend ledger, the
// workspace budget and the permission rules are real. Fixture names are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.ANTHROPIC_API_KEY = 'test-key-not-real';
process.env.AI_INPUT_USD_PER_MILLION = '3';
process.env.AI_OUTPUT_USD_PER_MILLION = '15';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const photos = await import('../src/field/photos.js');
const team = await import('../src/field/team.js');
const ai = await import('../src/field/photo-ai.js');

// ---- Anthropic stub: records each request body, answers with canned text and usage ----
const calls = [];
let reply = 'Model text.';
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  if (String(url).startsWith('https://api.anthropic.com/')) {
    calls.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ model: 'claude-fable-5-1', stop_reason: 'end_turn', content: [{ type: 'text', text: reply }], usage: { input_tokens: 1000, output_tokens: 200 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return realFetch(url, init);
};

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { globalThis.fetch = realFetch; await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); calls.length = 0; reply = 'Model text.'; });

const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS photo ai' });
  await q("UPDATE workspaces SET plan='internal' WHERE id=?", [workspaceId]);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'photoai.example']);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const job = await field.createJobTx(scope, { customer_name: 'Zinnia Zelda' });
  const shots = [];
  for (const [stage, caption] of [['before', 'Front slope, lifted shingles'], ['during', 'Tear-off at the ridge']]) {
    shots.push(await photos.insertPhoto(scope, { client_uuid: crypto.randomUUID(), job_id: job.id, stage, thumb: JPEG, caption, taken_at: '2026-10-03T15:00:00Z' }));
  }
  return { scope, pid: p.insertId, job, shots, b: createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` }) };
}
async function crew(t) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.scope.workspaceId, 'crew@example.com', hashPassword('longenough123'), 'Pat Pine', 'member']);
  const role = await team.createRole(t.scope, { name: 'Crew view', permissions: ['jobs.view'] });
  await team.setUserRole(t.scope, { user_id: r.insertId, role_id: role.id });
  return { userId: r.insertId, b: createBrowser(app, { cookie: `rh_session=${session(r.insertId, t.scope.workspaceId)}` }) };
}
const post = (u, path, fields) => u.b.post(path, fields);
const imagesIn = body => body.messages.flatMap(m => (Array.isArray(m.content) ? m.content : [])).filter(c => c.type === 'image').length;

test('the Photo AI page renders estimates for every action and never calls the model on GET', async () => {
  const t = await tenant();
  const res = await t.b.get(`/field/photo-ai?project=${t.pid}&job_id=${t.job.id}`);
  assert.equal(res.statusCode, 200, res.body);
  for (const label of ['Run summary', 'Run daily log', 'Run progress recap', 'Run walkthrough note', 'Run translation']) assert.ok(res.body.includes(label), label);
  assert.match(res.body, /Estimated cost: up to \$0\.\d+ \(2 photos/);
  const json = (await t.b.get(`/field/photo-ai?project=${t.pid}&job_id=${t.job.id}&format=json`)).json();
  assert.equal(json.extra.photos.length, 2);
  assert.equal(json.extra.estimates.summary.photos, 2);
  assert.ok(json.extra.estimates.summary.usd > 0);
  assert.equal(calls.length, 0, 'no paid call on page render');
});

test('Summarize sends thumbnails (never originals), saves a draft Photo Report and shows the run cost', async () => {
  const t = await tenant();
  reply = 'Overview: tear-off under way. [photo:1]';
  const res = await post(t, '/field/photo-ai', { project: String(t.pid), action: 'summarize', job_id: String(t.job.id), photo_ids: t.shots.map(s => String(s.id)) });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(calls.length, 1);
  assert.equal(imagesIn(calls[0]), 2, 'one thumbnail per photo');
  const { config } = await import('../src/config.js');
  assert.equal(calls[0].model, config.photoAiModel, 'r9: the model comes from config.photoAiModel (PHOTO_AI_MODEL, else ANTHROPIC_MODEL, else claude-sonnet-5-5)');
  assert.equal(calls[0].max_tokens, ai.MAX_TOKENS.summary);
  const r = await one("SELECT * FROM field_photo_reports WHERE kind='photo_report' AND job_id=?", [t.job.id]);
  assert.ok(r, 'report saved'); assert.match(r.title, /^Photo summary \(AI\) \d{4}-\d{2}-\d{2}$/); assert.equal(r.body_md, reply); assert.equal(r.status, 'draft');
  assert.equal(r.ai_input_tokens, 1000); assert.equal(r.ai_output_tokens, 200);
  assert.match(res.body, /Photo summary saved as a draft report\. Cost \$0\.0060/); // 1000 x $3/M + 200 x $15/M
  const spend = await one("SELECT COUNT(*) AS n FROM spend_reservations WHERE workspace_id=? AND provider='anthropic' AND state='settled'", [t.scope.workspaceId]);
  assert.equal(Number(spend.n), 1, 'the run went through the spend ledger');
});

test('Daily log, Progress recap and Walkthrough note save their reports; a day with no photos fails before any call', async () => {
  const t = await tenant();
  const P = { project: String(t.pid), job_id: String(t.job.id) };
  assert.equal((await post(t, '/field/photo-ai', { ...P, action: 'daily-log', for_date: '2026-10-03' })).statusCode, 200);
  assert.equal((await post(t, '/field/photo-ai', { ...P, action: 'progress-recap', from: '2026-10-01', to: '2026-10-04' })).statusCode, 200);
  assert.equal((await post(t, '/field/photo-ai', { ...P, action: 'walkthrough', transcript: 'Front slope has two lifted shingles. Gutter pulls away on the left.' })).statusCode, 200);
  const kinds = (await q('SELECT kind FROM field_photo_reports WHERE job_id=? ORDER BY id', [t.job.id])).map(r => r.kind);
  assert.deepEqual(kinds, ['daily_log', 'progress_recap', 'walkthrough']);
  assert.equal(calls.length, 3);
  const empty = await post(t, '/field/photo-ai', { ...P, action: 'daily-log', for_date: '2026-09-01' });
  assert.equal(empty.statusCode, 404, 'no photos that day');
  const backwards = await post(t, '/field/photo-ai', { ...P, action: 'progress-recap', from: '2026-10-05', to: '2026-10-01' });
  assert.equal(backwards.statusCode, 400);
  assert.equal(calls.length, 3, 'refused runs never reach the model');
});

test('Translate saves the translation; a crew role (jobs.view) may translate but not write reports, and sees no dollar figure', async () => {
  const t = await tenant();
  reply = 'El techo está terminado.';
  const tr = await post(t, '/field/photo-ai', { project: String(t.pid), action: 'translate', source: 'text', text: 'The roof is done.', to: 'es' });
  assert.equal(tr.statusCode, 200, tr.body);
  assert.ok(tr.body.includes('El techo está terminado.'));
  const row = await one('SELECT * FROM field_ai_translations WHERE project_id=?', [t.pid]);
  assert.equal(row.lang, 'es'); assert.equal(row.source_kind, 'text'); assert.equal(row.body, reply); assert.equal(row.source_text, 'The roof is done.');
  const bad = await post(t, '/field/photo-ai', { project: String(t.pid), action: 'translate', source: 'text', text: 'x', to: 'fr' });
  assert.equal(bad.statusCode, 400);

  const c = await crew(t);
  const page = await c.b.get(`/field/photo-ai?project=${t.pid}&job_id=${t.job.id}`);
  assert.equal(page.statusCode, 200);
  assert.ok(!/Estimated cost: up to \$/.test(page.body), 'no $ without money.view');
  assert.match(page.body, /Uses AI credit: 2 photos/);
  const before = calls.length;
  const sum = await post(c, '/field/photo-ai', { project: String(t.pid), action: 'summarize', job_id: String(t.job.id) });
  assert.equal(sum.statusCode, 403, 'summaries need jobs.edit');
  assert.equal(calls.length, before);
  const ctr = await post(c, '/field/photo-ai', { project: String(t.pid), action: 'translate', source: 'text', text: 'Gutter is loose.', to: 'es' });
  assert.equal(ctr.statusCode, 200, ctr.body);
  assert.ok(!/Cost \$/.test(ctr.body), 'no run cost without money.view');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_ai_translations WHERE project_id=?', [t.pid])).n), 2);
});

test('photo page: Caption (AI) writes an ai-sourced caption; Translate caption saves a caption translation; others need jobs.edit', async () => {
  const t = await tenant();
  const id = t.shots[0].id;
  const page = await t.b.get(`/field/photo?project=${t.pid}&id=${id}`);
  assert.equal(page.statusCode, 200);
  assert.ok(page.body.includes('Caption (AI)') && page.body.includes('Translate caption'));
  assert.equal(calls.length, 0);
  reply = '"Lifted shingles on the front slope near the ridge."';
  const cap = await post(t, '/field/photo', { project: String(t.pid), action: 'ai-caption', id: String(id) });
  assert.equal(cap.statusCode, 200, cap.body);
  const p = await photos.readPhoto(t.scope, id);
  assert.equal(p.caption, 'Lifted shingles on the front slope near the ridge.'); assert.equal(p.caption_source, 'ai');
  assert.equal(imagesIn(calls[0]), 1);
  reply = 'Tejas levantadas en la pendiente frontal.';
  const tr = await post(t, '/field/photo', { project: String(t.pid), action: 'translate-caption', id: String(id), to: 'es' });
  assert.equal(tr.statusCode, 200, tr.body);
  assert.ok(tr.body.includes('Tejas levantadas'));
  const row = await one('SELECT * FROM field_ai_translations WHERE source_kind=? AND source_id=?', ['caption', id]);
  assert.ok(row); assert.equal(row.source_text, 'Lifted shingles on the front slope near the ridge.');
  // A crew login may not AI-caption someone else's photo (the 'own' rule), and nothing is sent to the model.
  const c = await crew(t);
  const before = calls.length;
  const denied = await post(c, '/field/photo', { project: String(t.pid), action: 'ai-caption', id: String(id) });
  assert.equal(denied.statusCode, 403);
  assert.equal(calls.length, before);
});

test('a budget refusal is a clear 402 on the page, not a 500, and nothing is saved', async () => {
  const t = await tenant();
  await q("UPDATE workspaces SET plan='free' WHERE id=?", [t.scope.workspaceId]);
  process.env.AI_INPUT_USD_PER_MILLION = '500000'; // the estimate alone is over the free plan's $1 month
  try {
    const res = await post(t, '/field/photo-ai', { project: String(t.pid), action: 'summarize', job_id: String(t.job.id) });
    assert.equal(res.statusCode, 402, res.body);
    assert.match(res.body, /AI run stopped: Monthly data cap reached/);
  } finally { process.env.AI_INPUT_USD_PER_MILLION = '3'; }
  assert.equal(calls.length, 0);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_photo_reports WHERE job_id=?', [t.job.id])).n), 0);
});

// r7 (#104 blocker): AI dollar figures never reach a viewer without money.view, nor a Simple-mode non-owner, over
// ?format=json either (the field toolkit is exempt from the generic price scrub, so the handlers gate at the source).
const dollars = obj => {
  const hits = [];
  const walk = (v, path) => {
    if (v == null) return;
    if (typeof v === 'string') { if (/\$\d/.test(v)) hits.push(`${path}=${v}`); return; }
    if (typeof v !== 'object') return;
    for (const [k, x] of Object.entries(v)) { if (['usd', 'cost_usd', 'estimate_usd'].includes(k) && x != null) hits.push(`${path}.${k}=${x}`); walk(x, `${path}.${k}`); }
  };
  walk(obj, '$');
  return hits;
};
async function userWith(t, email, { role = 'member', permissions = null, uiMode = 'simple' } = {}) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at, ui_mode) VALUES (?,?,?,?,?,NOW(),?)', [t.scope.workspaceId, email, hashPassword('longenough123'), 'Lee Larch', role, uiMode]);
  if (permissions) { const fr = await team.createRole(t.scope, { name: `Role ${email}`, permissions }); await team.setUserRole(t.scope, { user_id: r.insertId, role_id: fr.id }); }
  return { userId: r.insertId, b: createBrowser(app, { cookie: `rh_session=${session(r.insertId, t.scope.workspaceId)}` }) };
}
async function aiJson(t, u) {
  const page = (await u.b.get(`/field/photo-ai?project=${t.pid}&job_id=${t.job.id}&format=json`)).json();
  const tr = await post(u, '/field/photo-ai', { project: String(t.pid), action: 'translate', source: 'text', text: 'Gutter is loose.', to: 'es', format: 'json' });
  assert.equal(tr.statusCode, 200, tr.body);
  const photoTr = await post(u, '/field/photo', { project: String(t.pid), action: 'translate-caption', id: String(t.shots[0].id), to: 'es', format: 'json' });
  assert.equal(photoTr.statusCode, 200, photoTr.body);
  const photoPage = (await u.b.get(`/field/photo?project=${t.pid}&id=${t.shots[0].id}&format=json`)).json();
  return { page, run: tr.json(), photoRun: photoTr.json(), photoPage };
}

test('JSON: no AI $ for a crew role, a custom admin role without money.*, or a Simple-mode member; owner and Advanced money.view see it', async () => {
  const t = await tenant();
  const cases = [
    ['crew (jobs.view)', await userWith(t, 'crew2@example.com', { permissions: ['jobs.view'] }), false],
    ["custom role with 'admin' but no money.*", await userWith(t, 'adm@example.com', { permissions: ['jobs.view', 'jobs.edit', 'documents.view', 'admin'], uiMode: 'advanced' }), false],
    ['Simple-mode member with money.view', await userWith(t, 'simple@example.com', { permissions: ['jobs.view', 'jobs.edit', 'money.view'] }), false],
    ['Advanced-mode member with money.view', await userWith(t, 'adv@example.com', { permissions: ['jobs.view', 'jobs.edit', 'money.view'], uiMode: 'advanced' }), true],
    ['owner', { b: t.b }, true],
  ];
  for (const [who, u, sees] of cases) {
    const out = await aiJson(t, u);
    const hits = dollars(out);
    if (!sees) {
      assert.deepEqual(hits, [], `${who}: no AI dollar figure anywhere in the JSON`);
      assert.equal(out.page.extra.estimates.summary.usd, null, who);
      assert.equal(out.page.extra.estimates.summary.input_tokens > 0, true, `${who}: the token budget stays`);
      assert.equal(out.run.extra.result.cost_usd, null, who);
      assert.equal(out.photoRun.result.cost_usd, null, who);
      assert.equal(out.photoRun.extra.translation.cost_usd, null, who);
      assert.equal(out.page.extra.ai_cost_visible, false, who);
      assert.match(out.page.extra.cost_lines.summary, /^Uses AI credit/, who);
    } else {
      assert.ok(out.page.extra.estimates.summary.usd > 0, who);
      assert.ok(out.run.extra.result.cost_usd > 0, who);
      assert.ok(out.photoRun.result.cost_usd > 0, who);
      assert.match(out.page.extra.cost_lines.summary, /^Estimated cost: up to \$/, who);
    }
  }
});

test('scrubAiCost keeps the shape and the token counts, nulls only the dollar keys; see=true is untouched', async () => {
  const { scrubAiCost } = await import('../src/tools/field-photo-ai.js');
  const v = { a: { usd: 0.5, input_tokens: 10 }, list: [{ cost_usd: 0.01, usage: { input: 1, output: 2 } }], when: new Date(0) };
  const s = scrubAiCost(v, false);
  assert.deepEqual(s.a, { usd: null, input_tokens: 10 });
  assert.deepEqual(s.list[0], { cost_usd: null, usage: { input: 1, output: 2 } });
  assert.ok(s.when instanceof Date);
  assert.equal(v.a.usd, 0.5, 'the original is not mutated');
  assert.equal(scrubAiCost(v, true), v);
});

// r9 (#104 blocker): a budget refusal quotes dollars ("AI run stopped: Monthly data cap reached ($1.00 ...)"). The flash,
// the error and the JSON carry that text only for a viewer who may see AI cost; everyone else gets "$***".
test('probe: a budget refusal shows no $ to a crew role or a Simple-mode member, on the page or in JSON; the owner sees it', async () => {
  const t = await tenant();
  await q("UPDATE workspaces SET plan='free' WHERE id=?", [t.scope.workspaceId]);
  const cases = [
    ['crew (jobs.view)', await userWith(t, 'crew9@example.com', { permissions: ['jobs.view'] }), false],
    ['Simple-mode member with money.view', await userWith(t, 'simple9@example.com', { permissions: ['jobs.view', 'jobs.edit', 'money.view'] }), false],
    ['owner', { b: t.b }, true],
  ];
  process.env.AI_INPUT_USD_PER_MILLION = '500000'; // any estimate is over the free plan's month
  try {
    for (const [who, u, sees] of cases) {
      const runs = [
        ['/field/photo-ai', { project: String(t.pid), action: 'translate', source: 'text', text: 'Gutter is loose.', to: 'es' }],
        ['/field/photo', { project: String(t.pid), action: 'translate-caption', id: String(t.shots[0].id), to: 'es' }],
      ];
      for (const [url, body] of runs) {
        for (const format of [null, 'json']) {
          const res = await post(u, url, format ? { ...body, format } : body);
          assert.equal(res.statusCode, 402, `${who} ${url} ${format}: ${res.body.slice(0, 300)}`);
          assert.match(res.body, /AI run stopped: Monthly data cap reached/, `${who} ${url} ${format}`);
          if (sees) assert.match(res.body, /\$1\.00/, `${who} ${url} ${format}: the owner sees the cap`);
          else {
            assert.doesNotMatch(res.body, /\$\s?\d/, `${who} ${url} ${format}: no dollar amount`);
            assert.match(res.body, /\$\*\*\*/, `${who} ${url} ${format}: the amount is masked, not dropped`);
          }
          if (format && !sees) { const j = res.json(); for (const k of ['flash', 'error', 'message']) if (typeof j[k] === 'string') assert.doesNotMatch(j[k], /\$\s?\d/, `${who} ${k}`); }
        }
      }
    }
  } finally { process.env.AI_INPUT_USD_PER_MILLION = '3'; }
  assert.equal(calls.length, 0, 'nothing reached the model');
});

test('aiErrorText masks amounts unless the viewer may see AI cost', async () => {
  const runs = await import('../src/field/photo-ai-runs.js');
  const msg = 'AI run stopped: Monthly data cap reached ($1.00 including pending calls).';
  assert.equal(runs.aiErrorText(msg, true), msg);
  assert.equal(runs.aiErrorText(msg, false), 'AI run stopped: Monthly data cap reached ($*** including pending calls).');
});
