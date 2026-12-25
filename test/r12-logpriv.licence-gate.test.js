// r12 track 1 (log privacy) carry-over: the publish gate must not treat 900100 as one of CRR's numbers. It is Marcos's
// KY real estate licence (acmeproperty.example only); Kentucky issues no state roofing contractor licence.
// Before this fix the stored-post paths (social_publish job, /x/social queue + publish, scheduler) built their gate
// context with qaContextFor, which carried no project, so the gate fell back to "any number in facts.json is ours"
// and a CRR post saying "License No. 900100" passed. A bare "KY #900100" passed everywhere. Fake fixtures only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { prePublishQA } = await import('../src/harvest/qa.js');
const { qaContextFor } = await import('../src/harvest/qa-db.js');
const { gatePost } = await import('../src/routes/harvest.js');
const { draftThroughGate } = await import('../src/tools/local.js');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(resetTables);

const FACTS = { phones: ['555-010-0100'], licences: [{ number: '900100', kind: 'real_estate', label: 'KY real estate licence', domains: ['acmeproperty.example'] }], domains: ['acmeproperty.example', 'acmeroofing.example'], mustAppear: [] };
const CRR = { id: 1, name: 'Acme Roofing', domain: 'acmeroofing.example', settings: null };
const MGR = { id: 2, name: 'Acme Property Group', domain: 'acmeproperty.example', settings: null };
const IMG = 'https://x.test/a.jpg';
const gate = (text, ctx = {}) => prePublishQA({ channel: 'facebook', text, mediaUrl: IMG }, { siblings: [], facts: FACTS, ...ctx });

test('pure gate: 900100 is never CRR\'s, in any shape; it stays the realty project\'s own', () => {
  for (const text of ['Fully insured. KY #900100.', 'Roof repair done right (900100).', 'License No. 900100.', 'Ours is 900100.']) {
    assert.ok(gate(text, { project: CRR }).failing.includes('PQ-03'), `CRR blocks: ${text}`);
    assert.ok(!gate(text, { project: MGR }).failing.includes('PQ-03'), `MGR passes: ${text}`);
  }
  // No project (a draft for a GBP, a review reply): a scoped licence is only ours when the draft names its domain.
  assert.ok(gate('License No. 900100.').failing.includes('PQ-03'), 'unscoped, no realty domain: blocked (fail closed)');
  assert.ok(gate('KY #900100. Call the office.').failing.includes('PQ-03'), 'unscoped bare number: blocked');
  assert.ok(!gate('License No. 900100. acmeproperty.example').failing.includes('PQ-03'), 'unscoped, names acmeproperty.example: ours');
  // Untyped legacy strings keep their old meaning (accepted, never offered to a writer).
  assert.ok(!prePublishQA({ channel: 'facebook', text: 'License No. 900100.', mediaUrl: IMG }, { siblings: [], facts: { ...FACTS, licences: ['900100'] } }).failing.includes('PQ-03'));
  // Other digits are not licence claims: a 6-digit number that is not a known licence does not trip the bare scan.
  assert.ok(!gate('We fixed 296260 shingles.', { project: CRR }).failing.includes('PQ-03'));
  // The owner's "I verified these" still releases the claim (recorded as released), like every other claim.
  const rel = prePublishQA({ channel: 'facebook', text: 'KY #900100.', mediaUrl: IMG, verified: { claims: true } }, { siblings: [], facts: FACTS, project: CRR });
  assert.ok(rel.released.includes('PQ-03'));
});

test('stored-post gate: qaContextFor carries the project, so a CRR post with 900100 is blocked and the MGR one is not', async () => {
  const { workspaceId } = await createWorkspaceWithOwner({ email: 'lic-owner@example.com', password: 'longenough123', workspaceName: 'Lic WS' });
  const workspace = { id: workspaceId };
  const crr = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?, ?, ?)', [workspace.id, 'Acme Roofing', 'acmeroofing.example']);
  const mgr = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?, ?, ?)', [workspace.id, 'Acme Property Group', 'acmeproperty.example']);
  const ctx = await qaContextFor({ projectId: crr.insertId, workspaceId: workspace.id });
  assert.equal(ctx.project?.domain, 'acmeroofing.example');
  // Another workspace's project id is never loaded.
  const other = { id: (await createWorkspaceWithOwner({ email: 'lic-other@example.com', password: 'longenough123', workspaceName: 'Other WS' })).workspaceId };
  assert.equal((await qaContextFor({ projectId: crr.insertId, workspaceId: other.id })).project, undefined);

  const post = (projectId, id) => ({ id, project_id: projectId, channel: 'facebook', body: 'New roof in Richmond. License No. 900100.', media_url: IMG });
  const crrRes = await gatePost(post(crr.insertId, 900001), workspace.id);
  assert.ok(crrRes.result.failing.includes('PQ-03'), `CRR stored post blocked: ${crrRes.ids}`);
  const mgrRes = await gatePost(post(mgr.insertId, 900002), workspace.id);
  assert.ok(!mgrRes.result.failing.includes('PQ-03'), `MGR stored post keeps its licence: ${mgrRes.ids}`);
});

test('GBP drafts: draftThroughGate scopes to the project, so a CRR GBP draft carrying 900100 never comes back ok', async () => {
  const calls = [];
  const fake = async () => { calls.push(1); return { text: 'Fresh shingles on a Richmond home this week. KY #900100.', model: 'fake', usage: {} }; };
  const g = await draftThroughGate({ system: 's', user: 'u', project: CRR }, fake);
  assert.equal(g.ok, false);
  assert.ok(g.failing.includes('PQ-03'));
  assert.equal(calls.length, 2, 'one automatic retry that names the rule');
});
