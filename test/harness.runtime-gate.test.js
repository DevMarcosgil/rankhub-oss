import test from 'node:test';
import assert from 'node:assert/strict';
import { issueBrief, validBrief, guardCall, structuredArgs, invalidScope } from '../src/harness/runtime-gate.js';

const context = { workspace: 1, project: 2, key: 3, session: 'shift', policy: 'abc', constitution: 1 };
const secret = 'test-only'.repeat(5);
test('Brief proof requires the same authorization and unexpired snapshot', () => {
  const proof = issueBrief(context, { jobs: 3 }, secret, 1000);
  assert.ok(validBrief(proof, context, secret, 1001));
  for (const field of Object.keys(context)) assert.ok(!validBrief(proof, {...context,[field]: 'other'}, secret, 1001));
  for (const bad of [null, 'x', proof+'a', proof.slice(1)]) assert.ok(!validBrief(bad, context, secret, 1001));
  assert.ok(!validBrief(proof, context, secret, 999));
  assert.ok(!validBrief(proof, context, secret, 901000));
  assert.ok(!validBrief(proof, context, '', 1001));
  assert.throws(() => issueBrief(context, {}, ''));
});
test('stop at final gate after durable intent prevents handler', async () => {
  let effects = 0;
  const result = await guardCall({ record: async () => {}, active: async () => { throw Object.assign(new Error(), {code:'harness_paused'}); },
    execute: async () => { effects++; } });
  assert.equal(result.status, 423);
  assert.equal(effects, 0);
});
test('intent failure is closed, receipt failure is explicitly uncertain', async () => {
  for (const failAt of [1,2]) {
    let effects = 0, count = 0;
    const result = await guardCall({record: async () => { if (++count === failAt) throw new Error('private'); },
      active: async () => {}, execute: async () => { effects++; return {status:200}; }});
    assert.equal(effects, failAt-1);
    assert.equal(result.body.error, failAt === 1 ? 'audit_unavailable' : 'outcome_uncertain');
    assert.ok(!JSON.stringify(result).includes('private'));
  }
});
test('invalid project aliases rejected and checklist objects survive', () => {
  for (const args of [{projectId:9},{project_id:1},{params:{project:2}},{project:1,project_domain:'other'}]) assert.ok(invalidScope(args));
  const tasks = [{title:'draft'}];
  assert.deepEqual(JSON.parse(structuredArgs({params:{tasks}}).params.tasks),tasks);
});
