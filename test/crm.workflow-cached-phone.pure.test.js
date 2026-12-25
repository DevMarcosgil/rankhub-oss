import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkPhone } from '../src/crm/phone-check.js';
import { config } from '../src/config.js';
import * as wf from '../src/crm/workflows.js';

test('number validation uses only a fresh scoped carrier cache and preserves format-only fallback', async t => {
  const existing = config.crm.workflowCachedPhoneValidation;
  t.after(() => { config.crm.workflowCachedPhoneValidation = existing; });
  config.crm.workflowCachedPhoneValidation = true;
  const scope = { workspaceId: 17, projectId: 29 };
  const reads = [];
  const events = [];
  let cached = { valid: 1, line_type: 'landline' };
  const db = {
    all: async () => [],
    get: async (sql, args) => {
      if (sql.includes('crm_workflows')) return { x: 1 };
      reads.push(args);
      assert.match(sql, /workspace_id=\? AND e164=\?/);
      assert.match(sql, /looked_up_at >= DATE_SUB/);
      return cached;
    },
    run: async (_sql, args) => { events.push(JSON.parse(args[6])); },
    after: () => {},
  };

  const phone = '+44 20 7946 0958';
  const landline = await checkPhone(db, scope, 8, phone);
  assert.deepEqual(landline, { valid: 'yes', reason: '', phone, line_type: 'landline', checked: 'carrier_cache' });
  assert.deepEqual(reads, [[17, '+442079460958']]);
  assert.deepEqual(events, [landline]);
  assert.ok(wf.triggerFiltersView().number_validation.includes('line_type'));
  assert.equal(wf.matches({ line_type: 'landline', checked: 'carrier_cache' }, landline), true);

  cached = { valid: 0, line_type: 'unknown' };
  assert.equal((await checkPhone(db, scope, 8, phone)).reason, 'carrier_invalid');
  cached = null;
  assert.equal((await checkPhone(db, scope, 8, phone)).checked, 'format');
  assert.equal((await checkPhone(db, scope, 8, '859-555-0142')).reason, 'reserved_fictional');
  assert.equal(reads.length, 3, 'format-invalid numbers never read the carrier cache');

  config.crm.workflowCachedPhoneValidation = false;
  cached = { valid: 1, line_type: 'mobile' };
  const format = await checkPhone(db, scope, 8, phone);
  assert.deepEqual(format, { valid: 'yes', reason: '', phone, line_type: 'unknown', checked: 'format' });
  assert.equal(reads.length, 3);
  assert.ok(wf.triggerFiltersView().number_validation.includes('line_type'), 'saved filters remain available when cache reads are off');
  assert.equal(wf.matches({ line_type: 'landline', checked: 'carrier_cache' }, format), false);
});
