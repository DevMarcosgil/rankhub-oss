// test/crm.deal-smart-tags.test.js — migration 594: owner-configured Deal Smart-Tag rules. The evaluator is
// pure; matched tags land on the deal's CONTACT (crm_contact_tags, the store.setTags pattern, additive only),
// applied from deal-record.saveDeal. A rule with a NULL threshold is inert — no default money values anywhere.
// Names and figures are fixtures. Needs MariaDB: TEST_DATABASE_URL=<redacted>
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const st = await import('../src/crm/deal-smart-tags.js');
const dr = await import('../src/crm/deal-record.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function workspace() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `st-owner${seq}@example.com`, password: 'longenough123', workspaceName: `WS smart tags ${seq}` });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `st${seq}.example`])).insertId);
  const scope = { workspaceId, projectId, userId };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const contact = await crm.createContactTx(scope, { name: 'Casey Customer', email: `st-casey${seq}@example.com` });
  const pipe = await crm.readPipeline({ ...scope, role: 'owner' });
  const deal = await crm.createOpportunityTx(scope, { contact_id: contact.id, stage_id: pipe.stages[0].id, title: 'Roof repair', amount_cents: 250000 });
  return { b, userId, workspaceId, projectId, scope, contact, stages: pipe.stages, pipelineId: pipe.pipeline_id, dealId: deal.id };
}
const rule = (t, f) => q('INSERT INTO crm_deal_smart_tag_rules (workspace_id, project_id, pipeline_id, tag_name, match_field, operator, threshold_cents, match_value, active) VALUES (?,?,?,?,?,?,?,?,?)',
  [t.workspaceId, t.projectId, f.pipeline_id ?? null, f.tag_name, f.match_field, f.operator ?? 'gte', f.threshold_cents ?? null, f.match_value ?? null, f.active ?? 1]);
const tagsOf = async (contactId) => (await crm.tagsFor([contactId])).get(contactId) || [];
const dealForEval = { amount_cents: 250000, probability: 80, pipeline_id: 7, stage_kind: 'open', external_source: 'ghl' };

test('evaluator: amount rules compare against threshold_cents with the rule operator', () => {
  const base = { active: 1, pipeline_id: null, match_field: 'amount_cents', tag_name: 'big-deal' };
  assert.deepEqual(st.evaluateDealSmartTagRules(dealForEval, [{ ...base, operator: 'gte', threshold_cents: 200000 }]), ['big-deal']);
  assert.deepEqual(st.evaluateDealSmartTagRules(dealForEval, [{ ...base, operator: 'gte', threshold_cents: 250001 }]), []);
  assert.deepEqual(st.evaluateDealSmartTagRules(dealForEval, [{ ...base, operator: 'lte', threshold_cents: 250000 }]), ['big-deal']);
  assert.deepEqual(st.evaluateDealSmartTagRules(dealForEval, [{ ...base, operator: 'eq', threshold_cents: 250000 }]), ['big-deal']);
  assert.deepEqual(st.evaluateDealSmartTagRules(dealForEval, [{ ...base, operator: 'eq', threshold_cents: 250001 }]), []);
  assert.deepEqual(st.evaluateDealSmartTagRules({ ...dealForEval, amount_cents: null }, [{ ...base, operator: 'gte', threshold_cents: 1 }]), [], 'no amount, no match');
});

test('evaluator: a NULL threshold is inert, an inactive rule never fires, a pipeline rule only fires in its pipeline', () => {
  const base = { pipeline_id: null, match_field: 'amount_cents', operator: 'gte', tag_name: 'big-deal' };
  assert.deepEqual(st.evaluateDealSmartTagRules(dealForEval, [{ ...base, active: 1, threshold_cents: null }]), [], 'NULL threshold: inert until the owner configures it');
  assert.deepEqual(st.evaluateDealSmartTagRules(dealForEval, [{ ...base, active: 0, threshold_cents: 1 }]), [], 'inactive');
  assert.deepEqual(st.evaluateDealSmartTagRules(dealForEval, [{ ...base, active: 1, threshold_cents: 1, pipeline_id: 99 }]), [], 'another pipeline');
  assert.deepEqual(st.evaluateDealSmartTagRules(dealForEval, [{ ...base, active: 1, threshold_cents: 1, pipeline_id: 7 }]), ['big-deal'], 'its pipeline');
});

test('evaluator: probability reads match_value; source reads external_source (not a source column); stage_kind matches the stage kind', () => {
  const base = { active: 1, pipeline_id: null, operator: 'gte', threshold_cents: null };
  assert.deepEqual(st.evaluateDealSmartTagRules(dealForEval, [{ ...base, match_field: 'probability', match_value: '50', tag_name: 'likely' }]), ['likely']);
  assert.deepEqual(st.evaluateDealSmartTagRules(dealForEval, [{ ...base, match_field: 'probability', match_value: '81', tag_name: 'likely' }]), []);
  assert.deepEqual(st.evaluateDealSmartTagRules(dealForEval, [{ ...base, match_field: 'probability', match_value: null, tag_name: 'likely' }]), [], 'no value configured: inert');
  assert.deepEqual(st.evaluateDealSmartTagRules(dealForEval, [{ ...base, match_field: 'source', match_value: 'GHL', tag_name: 'from-ghl' }]), ['from-ghl'], 'external_source, case-insensitive');
  assert.deepEqual(st.evaluateDealSmartTagRules({ ...dealForEval, external_source: null, source: 'ghl', contact_source: 'ghl' }, [{ ...base, match_field: 'source', match_value: 'ghl', tag_name: 'from-ghl' }]), [], 'a source/contact_source field on the row is not read — deals do not have one');
  assert.deepEqual(st.evaluateDealSmartTagRules(dealForEval, [{ ...base, match_field: 'source', match_value: '', tag_name: 'from-ghl' }]), [], 'blank value never matches');
  assert.deepEqual(st.evaluateDealSmartTagRules({ ...dealForEval, stage_kind: 'won' }, [{ ...base, match_field: 'stage_kind', match_value: 'WON', tag_name: 'winner' }]), ['winner']);
  assert.deepEqual(st.evaluateDealSmartTagRules(dealForEval, [
    { ...base, match_field: 'amount_cents', threshold_cents: 1, tag_name: 'big-deal' },
    { ...base, match_field: 'probability', match_value: '50', tag_name: 'big-deal' },
  ]), ['big-deal'], 'the same tag from two rules lands once');
});

test('persistence: a firing rule tags the deal contact additively; NULL-threshold and inactive rules add nothing', async () => {
  const t = await workspace();
  await rule(t, { tag_name: 'Big-Deal', match_field: 'amount_cents', operator: 'gte', threshold_cents: 200000 });
  await rule(t, { tag_name: 'unconfigured', match_field: 'amount_cents', operator: 'gte', threshold_cents: null });
  await rule(t, { tag_name: 'switched-off', match_field: 'amount_cents', operator: 'gte', threshold_cents: 1, active: 0 });
  await crm.setTags(t.scope, { contact_id: t.contact.id, tags: ['existing'] });

  const added = await st.applySmartTagsForDeal(t.scope, t.dealId);
  assert.deepEqual(added, ['big-deal'], 'normalized like contact tags, and only the firing rule');
  assert.deepEqual((await tagsOf(t.contact.id)).sort(), ['big-deal', 'existing'], 'the existing tag survives: smart tags never replace');
  assert.deepEqual(await st.applySmartTagsForDeal(t.scope, t.dealId), [], 'a second pass adds nothing twice');
});

test('persistence: probability and stage_kind rules read the stored deal; a small deal earns nothing', async () => {
  const t = await workspace();
  await q("UPDATE crm_opportunities SET probability=80, external_source='ghl' WHERE id=?", [t.dealId]);
  await rule(t, { tag_name: 'likely', match_field: 'probability', operator: 'gte', match_value: '50' });
  await rule(t, { tag_name: 'from-ghl', match_field: 'source', match_value: 'ghl' });
  await rule(t, { tag_name: 'winner', match_field: 'stage_kind', match_value: 'won' });
  assert.deepEqual((await st.applySmartTagsForDeal(t.scope, t.dealId)).sort(), ['from-ghl', 'likely'], 'the open stage is not won yet');
  const small = await crm.createOpportunityTx(t.scope, { contact_id: t.contact.id, stage_id: t.stages.find((s) => s.kind === 'won').id, title: 'Small win', amount_cents: 500 });
  assert.deepEqual(await st.applySmartTagsForDeal(t.scope, small.id), ['winner'], 'a deal created in the Won stage earns the stage tag');
});

test('saveDeal applies the rules: the result names the tags and they are on the contact', async () => {
  const t = await workspace();
  await rule(t, { tag_name: 'big-deal', match_field: 'amount_cents', operator: 'gte', threshold_cents: 200000 });
  await rule(t, { tag_name: 'winner', match_field: 'stage_kind', match_value: 'won' });
  const saved = await dr.saveDeal(t.scope, { opportunity_id: t.dealId, title: 'Roof repair, revised' });
  assert.deepEqual(saved.smart_tags, ['big-deal']);
  assert.deepEqual(await tagsOf(t.contact.id), ['big-deal']);
  const movedSave = await dr.saveDeal(t.scope, { opportunity_id: t.dealId, stage_id: t.stages.find((s) => s.kind === 'won').id, expected_stage_id: t.stages[0].id });
  assert.equal(movedSave.moved, true);
  assert.deepEqual(movedSave.smart_tags, ['winner'], 'the stage move is judged as the deal now stands');
  assert.deepEqual((await tagsOf(t.contact.id)).sort(), ['big-deal', 'winner']);
});
