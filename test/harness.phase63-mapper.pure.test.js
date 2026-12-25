// Phase 6.3 (2026-12-25) — the NAMED MCP mapper for custom tools carries
// the 6.3 fields. In runtime mode a key caller reaches MCP through
// run_tool only (named shortcuts are refused by design — they cannot
// supply a brief receipt), so the mapper is proven at the mapping layer:
// toRestCall must produce the custom-tools REST call with item_id,
// bundle_id, approval_id and note intact — a field missing from the
// hPut whitelist would be silently dropped here, and the bundle action
// would arrive at the handler without its work item.
import test from 'node:test';
import assert from 'node:assert/strict';
import { toRestCall } from '../src/api/mcp-tools.js';

test('phase63 mapper: harness_custom_tools carries the gate-bundle fields', () => {
  const rest = toRestCall('harness_custom_tools', {
    project: 7, run: true, action: 'bundle', tool_id: 11, version_id: 3,
    item_id: 42, bundle_id: 9, approval_id: 5, note: 'smoke done',
  });
  assert.ok(rest, 'the named mapper resolves');
  assert.equal(rest.path, '/api/v1/tools/harness/custom-tools');
  assert.equal(rest.body.action, 'bundle');
  assert.equal(rest.body.tool_id, 11);
  assert.equal(rest.body.item_id, 42, 'item_id survives the mapper whitelist');
  assert.equal(rest.body.bundle_id, 9, 'bundle_id survives the mapper whitelist');
  assert.equal(rest.body.approval_id, 5, 'approval_id survives the mapper whitelist');
  assert.equal(rest.body.note, 'smoke done', 'note survives the mapper whitelist');
});
