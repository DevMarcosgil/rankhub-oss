// test/r13-sales.ai-draft.test.js — r13 CC #85 (2026-10-06): AI proposal draft. Zero Claude calls on GET (estimate only);
// a POST Run calls Claude once (faked here, never the real API) and lands a DRAFT proposal; a line with no catalog match has
// no price; catalog lines are priced from the catalog through the template's Good rate; the scope text passes prePublishQA
// with the project, so a Acme Roofing draft that states a licence number is blocked and nothing is saved.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-r13-ai-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const proposals = await import('../src/field/proposals.js');
const ai = await import('../src/field/proposal-ai.js');

let app;
const real = { call: ai.aiDraftDeps.call, configured: ai.aiDraftDeps.configured };
let calls = []; let reply = null;
before(async () => {
  assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false });
  ai.aiDraftDeps.configured = () => true;
  ai.aiDraftDeps.call = async (req) => { calls.push(req); return { text: typeof reply === 'string' ? reply : JSON.stringify(reply), usage: { input: 1200, output: 400, model: 'claude-sonnet-5-5' } }; };
});
after(async () => { Object.assign(ai.aiDraftDeps, real); await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(async () => { await resetTables(); calls = []; reply = null; });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email, domain) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', domain]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, act, must };
}
const SCOPE = 'Remove the existing shingle roof down to the deck on both planes, install synthetic underlayment, new drip edge along the eaves, and architectural shingles. Haul away all debris and leave the site clean.';

test('cleanReply (pure): an id that is not an active catalog item of this project is no match; names kept, never priced from a guess', () => {
  const active = new Map([[5, { id: 5, name: 'Architectural shingles' }]]);
  const r = ai.cleanReply('```json\n{"scope":"x","lines":[{"catalog_id":5},{"catalog_id":5},{"catalog_id":77,"name":"Chimney cricket"},{"name":" ","catalog_id":null},{"name":"Skylight reflash","qty":2}]}\n```', active);
  assert.deepEqual(r.lines, [{ catalog_id: 5, name: 'Architectural shingles', qty: null }, { catalog_id: null, name: 'Chimney cricket', qty: null }, { catalog_id: null, name: 'Skylight reflash', qty: 2 }]);
  assert.throws(() => ai.cleanReply('not json at all', active), /expected shape/);
});

test('AI draft: GET shows the estimate with zero Claude calls; POST Run makes one call and a DRAFT; unmatched lines have no price; catalog lines priced from the catalog', async () => {
  const a = await tenant('ai-owner@example.com', 'acmeroofing.example');
  const f = await seedRoofr(a);
  const page = await a.b.get(`/field/proposals?project=${a.projectId}&job=${f.job.id}`);
  assert.equal(page.statusCode, 200); assert.match(page.body, /Run AI draft/);
  const json = (await a.b.get(`/field/proposals?format=json&project=${a.projectId}&job=${f.job.id}`)).json();
  assert.equal(json.extra.ai.configured, true); assert.equal(json.extra.ai.catalog_items, 7);
  assert.equal(calls.length, 0, 'no Claude call on GET');

  reply = { scope: SCOPE, lines: [{ catalog_id: f.catalog['Architectural shingles'] }, { catalog_id: f.catalog['Synthetic underlayment'] }, { catalog_id: 999999, name: 'Chimney cricket' }, { catalog_id: null, name: 'Skylight reflash', qty: 2 }] };
  const out = await a.must('proposals', { action: 'ai-draft', job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id, transcript: 'Check the north eave flashing.' });
  assert.match(calls[0].content.at(-1).text, /Check the north eave flashing/);
  assert.equal(calls.length, 1, 'one call per Run');
  assert.match(calls[0].system, /Claims register/); assert.match(calls[0].system, /never write a licence number/i);
  assert.ok(calls[0].content.at(-1).text.includes('squares: 24.6'), 'the measure totals are in the prompt');
  assert.ok(!/9000|\$90/.test(calls[0].content.at(-1).text), 'no catalog cost is sent to Claude');
  assert.deepEqual([out.lines, out.unmatched, out.ready], [2, 2, false]);
  const p = await proposals.readProposal(a.scope, out.proposal_id);
  assert.equal(p.status, 'draft'); assert.equal(p.template_id, null); assert.equal(p.intro, SCOPE);
  const o = p.options[0];
  assert.equal(o.ready, false);
  const byName = Object.fromEntries(o.lines.map(l => [l.name, l]));
  assert.deepEqual([byName['Architectural shingles'].qty, byName['Architectural shingles'].unit_cost_cents], [28, 9000], 'quantity from the measure, cost from the catalog');
  for (const n of ['Chimney cricket', 'Skylight reflash']) {
    assert.deepEqual([byName[n].unit_cost_cents, byName[n].cost_cents, byName[n].unit_price_cents, byName[n].line_total_cents, byName[n].ai_unmatched], [null, null, null, null, true], `${n}: no price`);
  }
  assert.ok(o.incomplete.some(t => /Skylight reflash \(no catalog match/.test(t)));
  assert.equal(o.total_cents, null, 'no total while a line has no price');
  await assert.rejects(proposals.sendProposal(a.scope, { id: p.id, revision: p.revision }), { statusCode: 400 }, 'cannot be shared until priced');
  const run = await one('SELECT status, proposal_id, input_tokens, output_tokens FROM field_proposal_ai_runs WHERE id=?', [out.run_id]);
  assert.deepEqual([run.status, Number(run.proposal_id), Number(run.input_tokens), Number(run.output_tokens)], ['done', out.proposal_id, 1200, 400]);

  // Only catalog lines: priced through the template's Good rate (markup 25%) like a template proposal.
  reply = { scope: SCOPE, lines: [{ catalog_id: f.catalog['Architectural shingles'] }, { catalog_id: f.catalog['Dump fee'] }] };
  const out2 = await a.must('proposals', { action: 'ai-draft', job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const o2 = (await proposals.readProposal(a.scope, out2.proposal_id)).options[0];
  assert.equal(o2.ready, true);
  const cost = Math.round(28 * 9000 * 1.06) + 45000;
  assert.equal(o2.cost_cents, cost); assert.equal(o2.subtotal_cents, Math.round(cost * 1.25));
  assert.equal(calls.length, 2);
});

test('AI draft QA: a Acme Roofing scope that states a licence number (or a price) is blocked, nothing saved, the run recorded as blocked; no Run permission = 403', async () => {
  const a = await tenant('ai-qa@example.com', 'acmeroofing.example');
  const f = await seedRoofr(a);
  for (const [text, id] of [[`${SCOPE} Licensed and insured, KY license #900100.`, 'PQ-03'], [`${SCOPE} Roofing licence #48213 on file.`, 'PQ-03'], [`${SCOPE} All for $9,500.`, 'PQ-06']]) {
    reply = { scope: text, lines: [{ catalog_id: f.catalog['Architectural shingles'] }] };
    const r = await a.act('proposals', { action: 'ai-draft', job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
    assert.equal(r.statusCode, 422, r.body); assert.match(r.json().error, new RegExp(id));
  }
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_proposals')).n), 0, 'nothing saved');
  const runs = await q('SELECT status, qa FROM field_proposal_ai_runs ORDER BY id');
  assert.deepEqual(runs.map(r => r.status), ['blocked', 'blocked', 'blocked']);
  assert.match(String(typeof runs[0].qa === 'string' ? runs[0].qa : JSON.stringify(runs[0].qa)), /PQ-03/);
  // A viewer login (no Run, no money.edit) is refused before any call.
  const before = calls.length;
  await q("UPDATE users SET role='viewer' WHERE id=?", [a.userId]);
  const denied = await a.act('proposals', { action: 'ai-draft', job_id: f.job.id, template_id: f.template_id });
  assert.ok([403, 401].includes(denied.statusCode), `viewer refused: ${denied.statusCode}`);
  assert.equal(calls.length, before, 'no Claude call when refused');
});
