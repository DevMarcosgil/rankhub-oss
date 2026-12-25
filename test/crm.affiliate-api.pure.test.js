// test/crm.affiliate-api.pure.test.js — GHL parity D-A5-082 with the flag CRM_AFFILIATE_API off (the default): no affiliate
// tools are listed over MCP, and the tool table maps each tool to one REST call. Pure (no database). Names are fixtures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
const { AFFILIATE_MCP_TOOLS, AFFILIATE_SPEC, affiliateRestCall } = await import('../src/api/affiliate-spec.js');
const { MCP_TOOLS } = await import('../src/api/mcp-tools.js');

test('the flag defaults to off, and with it off the MCP tool list has no affiliate tool', () => {
  assert.equal(config.crm.affiliateApi, false, 'CRM_AFFILIATE_API must default to off');
  assert.equal(MCP_TOOLS.some((t) => t.name.startsWith('affiliate_')), false);
});

test('five affiliate tools, all read-only, each with the money.view permission', () => {
  assert.equal(AFFILIATE_MCP_TOOLS.length, 5);
  assert.equal(AFFILIATE_SPEC.length, 5);
  for (const t of AFFILIATE_MCP_TOOLS) {
    assert.match(t.name, /^affiliate_[a-z_]+$/);
    assert.equal(t.annotations.readOnlyHint, true, `${t.name} must be read-only`);
    assert.match(t.description, /money permission money\.view/);
  }
  assert.deepEqual(AFFILIATE_MCP_TOOLS.map((t) => t.name).sort(),
    ['affiliate_affiliate', 'affiliate_affiliates', 'affiliate_campaigns', 'affiliate_commissions', 'affiliate_dashboard']);
});

test('the five former write tools are gone: no name maps to a REST call', () => {
  for (const name of ['affiliate_save_campaign', 'affiliate_add', 'affiliate_decide_commissions', 'affiliate_record_payout', 'affiliate_undo_payout']) {
    assert.equal(affiliateRestCall(name, { id: 1, payout_id: 1, confirm: true }), null, `${name} must not be an MCP tool`);
  }
});

test('each tool is one REST GET: a query string for the filters, an id goes in the path', () => {
  assert.deepEqual(affiliateRestCall('affiliate_affiliate', { id: 5, project: 2 }), { method: 'GET', path: '/api/v1/affiliates/affiliates/5?project=2' });
  assert.deepEqual(affiliateRestCall('affiliate_commissions', { status: 'approved' }), { method: 'GET', path: '/api/v1/affiliates/commissions?status=approved' });
  assert.equal(affiliateRestCall('not_an_affiliate_tool', {}), null);
});
