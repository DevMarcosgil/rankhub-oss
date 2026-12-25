import test from 'node:test';
import assert from 'node:assert/strict';
process.env.HARNESS_RUNTIME='1';
process.env.HARNESS_KEYS='1';
process.env.HARNESS_BRIEF='1';
const {httpToolList,allowsRegistryTool,agentRoute} = await import('../src/api/mcp-catalog.js');
const auth={kind:'api-key',apiKey:{scopes:['read','tool:harness/brief']}};
test('strict discovery and routing share the same tool boundary',()=>{
  assert.deepEqual(httpToolList(auth).map(x=>x.name).sort(),['harness_brief','list_tools','run_tool']);
  assert.ok(allowsRegistryTool(auth,'harness/brief'));
  assert.ok(!allowsRegistryTool(auth,'harness/worklog'));
  assert.ok(agentRoute('/api/v1/tools/:toolkit/:tool'));
  assert.ok(!agentRoute('/api/v1/actions'));
  assert.ok(!agentRoute('/harness'));
  assert.ok(!agentRoute('/api/v1/tools/:toolkit/:tool/export.csv'));
  assert.ok(httpToolList().length>3);
});
